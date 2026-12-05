// Test stand-in for the Pi-hosted TUI package; a local smoke exercises the real renderer.
class Input {
  constructor() { this.value = ''; }
  getValue() { return this.value; }
  setValue(value) { this.value = value; }
  handleInput(value) { this.value += value; }
  render(width) { return [`> ${this.value}`.slice(0, width)]; }
}

module.exports = {
  Input,
  matchesKey: (data, key) => data === key || (key === 'enter' && data === '\r'),
  truncateToWidth: (text, width) => text.slice(0, width),
  wrapTextWithAnsi: (text, width) => Array.from({ length: Math.ceil(text.length / width) }, (_, i) => text.slice(i * width, (i + 1) * width)),
};
