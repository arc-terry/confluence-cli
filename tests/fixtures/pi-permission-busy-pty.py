"""Drive the stock terminal with synthetic tool/review input, not API calls."""
import errno
import fcntl
import json
import os
import pty
import select
import struct
import subprocess
import sys
import termios
import time
from pathlib import Path

scenario = os.environ['PI_PERMISSION_BUSY_CASE']
audit = Path(os.environ['PI_PERMISSION_BUSY_AUDIT'])
config = Path(os.environ['CONFLUENCE_CONFIG_DIR']) / 'config.json'
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 60, 180, 0, 0))
child = subprocess.Popen(sys.argv[1:], stdin=slave, stdout=slave, stderr=slave, cwd=os.environ['HOME'])
os.close(slave)
output = bytearray()


def drain(seconds):
    end = time.monotonic() + seconds
    while True:
        remaining = end - time.monotonic()
        if remaining <= 0 or not select.select([master], [], [], min(0.05, remaining))[0]:
            return
        try:
            value = os.read(master, 65536)
        except OSError as error:
            if error.errno == errno.EIO:
                return
            raise
        if not value:
            return
        output.extend(value)


def events():
    if not audit.exists():
        return []
    # Only parse complete log records.
    return [json.loads(line) for line in audit.read_text().split('\n')[:-1]]


def wait_for(predicate, message):
    end = time.monotonic() + 8
    while time.monotonic() < end:
        if predicate():
            return
        if child.poll() is not None:
            break
        drain(0.1)
    raise AssertionError(message + '\nAUDIT: ' + str(events()) + '\nPTY: ' + output.decode(errors='replace')[-6000:])


def seen(name):
    return any(entry['event'] == name for entry in events())


def submit_permission_command(args):
    cursor = len(events())
    os.write(master, f'/confluence-permissions {args}\r'.encode())
    wait_for(lambda: any(entry['event'] == 'command-done' and entry['args'] == args
                         for entry in events()[cursor:]), f'No acknowledgment for {args}')


try:
    wait_for(lambda: b'PERMISSION_BUSY_READY' in output, 'Pi did not become ready')
    os.write(master, b'start synthetic tool\r')
    wait_for(lambda: seen('held'), 'Pi never entered the actual tool')
    if scenario == 'review':
        wait_for(lambda: b'SYNTHETIC_APPROVAL_HELD' in output, 'Pi did not render its review')
        os.write(master, b'\x1b[B')  # select No before testing Enter in the inert dialog
    os.write(master, b'/confluence-permissions reload\r')
    if scenario == 'tool':
        wait_for(lambda: seen('command-done') and b'Generation: 2' in output and b'ENG: page.update' in output,
                 'Reload did not render a loaded generation while the tool was held')
        prior_to_stop = events()
        os.write(master, b'\x1b')  # stock Stop while the actual tool still holds its signal
    else:
        wait_for(lambda: seen('review-closed'), 'No observed completion of the synthetic dialog')
        prior_to_stop = None
    wait_for(lambda: seen('settled'), 'The synthetic run did not settle')
    if scenario == 'review':
        submit_permission_command('list')  # capture the idle generation before changing disk
    saved = json.loads(config.read_text())
    saved['profiles']['sandbox']['piPermissions'] = {'OPS': ['page.create']}
    config.write_text(json.dumps(saved))
    submit_permission_command('reload')
    if scenario == 'review':
        submit_permission_command('list')  # distinguish the observed fresh reload from the modal submit
    wait_for(lambda: b'OPS: page.create' in output, 'Fresh reload did not render the new saved grants')
    print(json.dumps({'beforeStop': prior_to_stop, 'events': events(), 'terminal': output.decode(errors='replace')}))
finally:
    if child.poll() is None:
        child.terminate()
        try:
            child.wait(timeout=5)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait()
    os.close(master)
