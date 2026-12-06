const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { fileURLToPath } = require('node:url');

const DEFAULT_LIMITS = Object.freeze({
  maxBodyBytes: 1_048_576,
  maxPropertyBytes: 262_144,
  maxAttachmentFiles: 10,
  maxAttachmentFileBytes: 26_214_400,
  maxAttachmentTotalBytes: 104_857_600,
});

const LIMIT_ENV = Object.freeze({
  maxBodyBytes: 'CONFLUENCE_PI_MAX_BODY_BYTES',
  maxPropertyBytes: 'CONFLUENCE_PI_MAX_PROPERTY_BYTES',
  maxAttachmentFiles: 'CONFLUENCE_PI_MAX_ATTACHMENT_FILES',
  maxAttachmentFileBytes: 'CONFLUENCE_PI_MAX_ATTACHMENT_FILE_BYTES',
  maxAttachmentTotalBytes: 'CONFLUENCE_PI_MAX_ATTACHMENT_TOTAL_BYTES',
});

function hasText(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function isTrueLike(value) {
  return ['1', 'true', 'yes', 'on'].includes(String(value).trim().toLowerCase());
}

function makeError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function projectError(message) {
  return makeError('PROJECT_PATH', message);
}

function cancellationError(message) {
  return makeError('CANCELLED', message);
}

function confirmationMismatchError(message) {
  return makeError('CONFIRMATION_MISMATCH', message);
}

function noUiError(message) {
  return makeError('NO_UI', message);
}

function isInsideProject(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function requireString(value, name) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw makeError('INVALID_ARGUMENT', `${name} must be a non-empty string.`);
  }
  return value;
}

function canonicalProjectRoot(projectRoot) {
  const resolvedRoot = path.resolve(requireString(projectRoot, 'projectRoot'));
  return fs.realpathSync(resolvedRoot);
}

function parseLimit(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return { value: fallback, valid: true };
  }

  const trimmed = String(raw).trim();
  if (!/^[1-9][0-9]*$/.test(trimmed)) {
    return { value: fallback, valid: false };
  }

  const value = Number(trimmed);
  if (!Number.isSafeInteger(value)) {
    return { value: fallback, valid: false };
  }

  return { value, valid: true };
}

function parseLimits(env = {}) {
  const values = { ...DEFAULT_LIMITS };
  let valid = true;

  for (const [key, envName] of Object.entries(LIMIT_ENV)) {
    const parsed = parseLimit(env[envName], DEFAULT_LIMITS[key]);
    values[key] = parsed.value;
    valid = valid && parsed.valid;
  }

  return {
    limits: Object.freeze(values),
    valid,
  };
}

function parseSpaces(rawSpaces) {
  const spaces = new Set();
  if (!hasText(rawSpaces)) {
    return { spaces, valid: false };
  }

  for (const token of String(rawSpaces).split(',')) {
    const normalized = token.trim();
    if (normalized === '') {
      continue;
    }
    if (/[*?]/.test(normalized)) {
      return { spaces: new Set(), valid: false };
    }
    spaces.add(normalized.toUpperCase());
  }

  return { spaces, valid: spaces.size > 0 };
}

function readWriteConfig(env = {}) {
  const writesEnabled = String(env.CONFLUENCE_PI_WRITES ?? '').trim() === 'true';
  const spaceConfig = parseSpaces(env.CONFLUENCE_PI_WRITE_SPACES);
  const limitConfig = parseLimits(env);

  return Object.freeze({
    enabled: Boolean(writesEnabled && spaceConfig.valid),
    spaces: Object.freeze(new Set(spaceConfig.spaces)),
    limits: limitConfig.limits,
    limitsValid: limitConfig.valid,
  });
}

function assertWriteEnabled(env = {}) {
  if (isTrueLike(env.CONFLUENCE_READ_ONLY)) {
    throw makeError('READ_ONLY', 'Writes are blocked by CONFLUENCE_READ_ONLY.');
  }

  const config = readWriteConfig(env);
  if (!config.enabled) {
    throw makeError('WRITE_DISABLED', 'Confluence writes are not enabled.');
  }
  if (!config.limitsValid) {
    throw makeError('INVALID_LIMITS', 'Confluence Pi payload limits are invalid.');
  }

  return {
    spaces: config.spaces,
    limits: config.limits,
  };
}

function normalizeAllowedSpaces(allowedSpaces) {
  if (allowedSpaces instanceof Set || Array.isArray(allowedSpaces)) {
    return new Set(Array.from(allowedSpaces, (space) => String(space).trim().toUpperCase()).filter(Boolean));
  }
  return new Set();
}

function resolveTargetSpaceKey(target) {
  const raw = target?.spaceKey ?? target?.space?.key;
  if (raw === undefined || raw === null) {
    return undefined;
  }
  const normalized = String(raw).trim();
  if (normalized === '') {
    return undefined;
  }
  return normalized.toUpperCase();
}

function assertAllowedSpaces(targets, allowedSpaces) {
  const allowed = normalizeAllowedSpaces(allowedSpaces);

  for (const target of targets || []) {
    const spaceKey = resolveTargetSpaceKey(target);
    if (!spaceKey) {
      throw makeError('SPACE_NOT_RESOLVED', 'A target space must be resolved before authorization.');
    }
    if (!allowed.has(spaceKey)) {
      throw makeError('SPACE_NOT_ALLOWED', `Space ${spaceKey} is not allowed.`);
    }
  }
}

function resolveProjectInputFile(projectRoot, candidate) {
  const root = canonicalProjectRoot(projectRoot);
  const resolved = path.resolve(root, requireString(candidate, 'path'));
  const canonical = fs.realpathSync(resolved);

  if (!isInsideProject(root, canonical)) {
    throw projectError('Path must stay inside the project directory.');
  }

  const stat = fs.statSync(canonical);
  if (!stat.isFile()) {
    throw projectError('Path must resolve to a regular file inside the project directory.');
  }

  return canonical;
}

function resolveProjectOutputPath(projectRoot, candidate) {
  const root = canonicalProjectRoot(projectRoot);
  const resolved = path.resolve(root, requireString(candidate, 'path'));
  let current = resolved;
  const suffix = [];

  while (!fs.existsSync(current)) {
    try {
      const linkStat = fs.lstatSync(current);
      if (linkStat.isSymbolicLink()) {
        throw projectError('Path must stay inside the project directory.');
      }
    } catch (error) {
      if (error.code !== 'ENOENT') {
        throw error;
      }
    }

    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    suffix.unshift(path.basename(current));
    current = parent;
  }

  if (!fs.existsSync(current)) {
    throw projectError('Path must stay inside the project directory.');
  }

  const canonicalAncestor = fs.realpathSync(current);
  if (!isInsideProject(root, canonicalAncestor)) {
    throw projectError('Path must stay inside the project directory.');
  }

  const ancestorStat = fs.statSync(canonicalAncestor);
  if (suffix.length > 0 && !ancestorStat.isDirectory()) {
    throw projectError('Path must stay inside the project directory.');
  }

  return suffix.length === 0
    ? canonicalAncestor
    : path.join(canonicalAncestor, ...suffix);
}

function resolveProjectReadOutputPath(projectRoot, candidate) {
  const root = canonicalProjectRoot(projectRoot);
  const outputPath = resolveProjectOutputPath(root, candidate);
  const gitDirectory = path.join(root, '.git');

  if (isInsideProject(gitDirectory, outputPath)) {
    throw projectError('Output path must not be inside the project Git metadata directory.');
  }

  return outputPath;
}

function resolveProjectNewOutputFile(projectRoot, candidate) {
  const outputPath = resolveProjectReadOutputPath(projectRoot, candidate);
  if (fs.existsSync(outputPath) && fs.statSync(outputPath).isFile()) {
    throw projectError('Output path must not overwrite an existing regular file inside the project directory.');
  }
  return outputPath;
}

// Public read tools stay independent of permission loading. Protect known
// stores by path (including symlink aliases) without opening their contents.
function assertPiReadPath(projectRoot, candidate, { env = process.env, input = false, directory = false } = {}) {
  const { CONFIG_DIR, CONFIG_FILE, readPiCredentialReferences } = require('../config');
  const guarded = new Set([path.resolve(CONFIG_DIR), path.resolve(CONFIG_FILE)]);
  const configs = new Set([path.resolve(CONFIG_FILE)]);
  const agentNames = ['auth.json', 'settings.json', 'models.json'];
  function guardDirectory(dir, names) {
    guarded.add(dir);
    for (const name of names) guarded.add(path.join(dir, name));
  }
  function agentDir(base, home, value) {
    // Match stock Pi's path normalization, including ~ and file URLs.
    if (value === '~') return home;
    if (value.startsWith('~/') || (process.platform === 'win32' && value.startsWith('~\\'))) {
      return path.join(home, value.slice(2));
    }
    if (value.startsWith('file://')) return fileURLToPath(value);
    if (process.platform === 'win32' && !value.includes('\\')) {
      const drive = /^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i.exec(value);
      if (drive) return path.resolve(`${drive[1]}:/`, drive[2] ?? '');
    }
    return path.resolve(base, value);
  }
  function contains(root, target) {
    // Conservative on case-insensitive filesystems, including default macOS.
    const relative = path.relative(root.toLowerCase(), target.toLowerCase());
    return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
  }
  function resolveCredentialReference(base, reference) {
    // A lexical collapse could skip an intermediate directory or symlink
    // the OS would have to traverse. Refuse before discarding any component.
    if (reference.split(path.sep === '\\' ? /[\\/]/ : '/').includes('..')) {
      throw projectError('Could not verify the credential reference path.');
    }
    return path.resolve(base, reference);
  }
  function canonicalFuturePath(current) {
    let tail = [];
    let links = 0;
    for (;;) {
      try { return path.join(fs.realpathSync.native(current), ...tail); } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
      }
      try {
        const link = fs.readlinkSync(current);
        if (++links > 40) throw projectError('Could not verify the project path.');
        current = resolveCredentialReference(path.dirname(current), link);
        continue;
      } catch (error) {
        if (!['ENOENT', 'ENOTDIR', 'EINVAL'].includes(error.code)) throw error;
      }
      const parent = path.dirname(current);
      if (current === parent) return path.resolve(current, ...tail);
      tail = [path.basename(current), ...tail];
      current = parent;
    }
  }
  try {
    guardDirectory(path.resolve(projectRoot, '.pi'), agentNames);
    for (const [base, environment] of [[process.cwd(), process.env], [projectRoot, env]]) {
      const homeOverride = process.platform === 'win32' ? environment.USERPROFILE : environment.HOME;
      const home = path.resolve(base, environment === process.env ? os.homedir() : homeOverride || os.homedir());
      const configDirs = [path.join(home, '.confluence-cli'),
        path.join(path.resolve(base, environment.XDG_CONFIG_HOME || path.join(home, '.config')), 'confluence-cli')];
      if (hasText(environment.CONFLUENCE_CONFIG_DIR)) configDirs.push(path.resolve(base, environment.CONFLUENCE_CONFIG_DIR));
      for (const dir of configDirs) {
        guardDirectory(dir, ['config.json']);
        configs.add(path.join(dir, 'config.json'));
      }
      guardDirectory(path.join(home, '.pi', 'agent'), agentNames);
      if (hasText(environment.PI_CODING_AGENT_DIR)) guardDirectory(agentDir(base, home, environment.PI_CODING_AGENT_DIR), agentNames);
      guarded.add(path.join(home, '.netrc'));
      guarded.add(path.join(home, '_netrc'));
      // NETRC is an exact path, unlike TLS values normalized by getConfig.
      if (typeof environment.NETRC === 'string' && environment.NETRC.length) {
        guarded.add(resolveCredentialReference(base, environment.NETRC));
      }
      for (const name of ['CONFLUENCE_TLS_CA_CERT', 'CONFLUENCE_TLS_CLIENT_CERT', 'CONFLUENCE_TLS_CLIENT_KEY']) {
        const value = environment[name];
        if (hasText(value)) guarded.add(resolveCredentialReference(base, value.trim()));
      }
    }
    for (const config of configs) {
      for (const ref of readPiCredentialReferences(config)) {
        // Relative saved TLS paths are interpreted in the actual client cwd,
        // not relative to the config file. Cover the CLI (project) and host.
        guarded.add(resolveCredentialReference(projectRoot, ref));
        guarded.add(resolveCredentialReference(process.cwd(), ref));
      }
    }
    for (const store of guarded) {
      for (const name of [store, canonicalFuturePath(store)]) {
        if (contains(name, candidate) || (directory && contains(candidate, name))) {
          throw projectError('Project file operation overlaps a protected settings or credential path.');
        }
      }
    }
    if (input && fs.statSync(candidate).nlink !== 1) {
      throw projectError('File conversion does not accept hard-linked inputs.');
    }
    if (directory && fs.existsSync(candidate)) {
      // Export/download can generate names from remote data. Never reuse a
      // populated destination, whose children could alias protected files.
      const dir = fs.opendirSync(candidate);
      try {
        if (dir.readSync() !== null) throw projectError('Use a new or empty project output directory.');
      } finally {
        dir.closeSync();
      }
    }
  } catch (error) {
    if (error.code === 'PROJECT_PATH') throw error;
    throw projectError('Could not verify the project path.');
  }
}

function snapshotFile(filePath) {
  const canonicalPath = fs.realpathSync(requireString(filePath, 'path'));
  const stat = fs.statSync(canonicalPath);
  if (!stat.isFile()) {
    throw projectError('Path must resolve to a regular file.');
  }

  return Object.freeze({
    path: canonicalPath,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    sha256: crypto.createHash('sha256').update(fs.readFileSync(canonicalPath)).digest('hex'),
  });
}

function verifyFileSnapshots(fileSnapshots) {
  for (const snapshot of fileSnapshots || []) {
    let canonicalPath;
    try {
      canonicalPath = fs.realpathSync(snapshot.path);
    } catch (error) {
      throw makeError('STALE_FILE', 'File snapshot changed after confirmation.');
    }

    if (canonicalPath !== snapshot.path) {
      throw makeError('STALE_FILE', 'File snapshot changed after confirmation.');
    }

    const stat = fs.statSync(canonicalPath);
    if (!stat.isFile()) {
      throw makeError('STALE_FILE', 'File snapshot changed after confirmation.');
    }

    const sha256 = crypto.createHash('sha256').update(fs.readFileSync(canonicalPath)).digest('hex');
    if (
      stat.size !== snapshot.size
      || stat.mtimeMs !== snapshot.mtimeMs
      || sha256 !== snapshot.sha256
    ) {
      throw makeError('STALE_FILE', 'File snapshot changed after confirmation.');
    }
  }
}

function byteLength(value) {
  return Buffer.byteLength(String(value), 'utf8');
}

function ensureWithinLimit(actualBytes, limit, label) {
  if (actualBytes > limit) {
    throw makeError('PAYLOAD_TOO_LARGE', `${label} exceeds the configured limit.`);
  }
}

function normalizeBodySource(input, projectRoot, limits, snapshots, required) {
  const hasContent = hasText(input.content);
  const hasContentFile = hasText(input.contentFile ?? input.file);

  if (hasContent && hasContentFile) {
    throw makeError('PAYLOAD_INVALID', 'Use only one of content or contentFile.');
  }

  if (!hasContent && !hasContentFile) {
    if (required) {
      throw makeError('PAYLOAD_INVALID', 'Either content or contentFile is required.');
    }
    return { present: false };
  }

  if (hasContent) {
    const serialized = String(input.content);
    const bodyBytes = byteLength(serialized);
    ensureWithinLimit(bodyBytes, limits.maxBodyBytes, 'Body');
    return {
      present: true,
      input: { content: serialized, bodyBytes },
    };
  }

  const canonical = resolveProjectInputFile(projectRoot, input.contentFile ?? input.file);
  const text = fs.readFileSync(canonical, 'utf8');
  const bodyBytes = Buffer.byteLength(text, 'utf8');
  ensureWithinLimit(bodyBytes, limits.maxBodyBytes, 'Body');
  snapshots.push(snapshotFile(canonical));
  return {
    present: true,
    input: { contentFile: canonical, bodyBytes },
  };
}

function normalizePropertyValue(input, projectRoot, limits, snapshots) {
  const hasValue = Object.prototype.hasOwnProperty.call(input, 'value') && input.value !== undefined;
  const hasValueFile = hasText(input.valueFile ?? input.file);

  if (hasValue && hasValueFile) {
    throw makeError('PAYLOAD_INVALID', 'Use only one of value or valueFile.');
  }

  if (!hasValue && !hasValueFile) {
    throw makeError('PAYLOAD_INVALID', 'Either value or valueFile is required.');
  }

  if (hasValue) {
    const serialized = JSON.stringify(input.value);
    const propertyBytes = byteLength(serialized);
    ensureWithinLimit(propertyBytes, limits.maxPropertyBytes, 'Property value');
    return {
      present: true,
      input: { value: serialized, propertyBytes },
    };
  }

  const canonical = resolveProjectInputFile(projectRoot, input.valueFile ?? input.file);
  const text = fs.readFileSync(canonical, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw makeError('PAYLOAD_INVALID', 'Property value file must contain valid JSON.');
  }
  const propertyBytes = byteLength(JSON.stringify(parsed));
  ensureWithinLimit(propertyBytes, limits.maxPropertyBytes, 'Property value');
  snapshots.push(snapshotFile(canonical));
  return {
    present: true,
    input: { valueFile: canonical, propertyBytes },
  };
}

function normalizeAttachmentFiles(input, projectRoot, limits, snapshots) {
  const source = input.files ?? input.file ?? input.attachmentFiles;
  const files = Array.isArray(source) ? source : (source === undefined || source === null ? [] : [source]);

  if (files.length === 0) {
    throw makeError('PAYLOAD_INVALID', 'At least one attachment file is required.');
  }
  if (files.length > limits.maxAttachmentFiles) {
    throw makeError('PAYLOAD_TOO_LARGE', 'Attachment file count exceeds the configured limit.');
  }

  const canonicalFiles = [];
  let totalBytes = 0;
  for (const file of files) {
    const canonical = resolveProjectInputFile(projectRoot, file);
    const stat = fs.statSync(canonical);
    if (!stat.isFile()) {
      throw projectError('Attachment files must be regular files inside the project directory.');
    }
    if (stat.size > limits.maxAttachmentFileBytes) {
      throw makeError('PAYLOAD_TOO_LARGE', 'Attachment file size exceeds the configured limit.');
    }
    totalBytes += stat.size;
    canonicalFiles.push(canonical);
    snapshots.push(snapshotFile(canonical));
  }

  if (totalBytes > limits.maxAttachmentTotalBytes) {
    throw makeError('PAYLOAD_TOO_LARGE', 'Attachment payload exceeds the configured limit.');
  }

  return {
    present: true,
    input: { files: canonicalFiles },
  };
}

function normalizePayloadForOperation(operation, rawInput, projectRoot, limits, snapshots) {
  const input = { ...(rawInput || {}) };

  switch (operation) {
  case 'confluence_create':
  case 'confluence_create_child': {
    const type = input.type ?? 'page';
    if (type === 'folder') {
      if (hasText(input.content) || hasText(input.contentFile ?? input.file)) {
        throw makeError('PAYLOAD_INVALID', 'Folders must not include a page body.');
      }
      break;
    }

    const body = normalizeBodySource(input, projectRoot, limits, snapshots, true);
    Object.assign(input, body.input);
    delete input.file;
    break;
  }
  case 'confluence_update': {
    const hasTitle = hasText(input.title);
    const body = normalizeBodySource(input, projectRoot, limits, snapshots, false);
    if (!hasTitle && !body.present) {
      throw makeError('PAYLOAD_INVALID', 'At least one of title, content, or contentFile is required.');
    }
    if (body.present) {
      Object.assign(input, body.input);
    }
    delete input.file;
    break;
  }
  case 'confluence_comment_create': {
    const body = normalizeBodySource(input, projectRoot, limits, snapshots, true);
    Object.assign(input, body.input);
    delete input.file;
    break;
  }
  case 'confluence_property_set': {
    const value = normalizePropertyValue(input, projectRoot, limits, snapshots);
    Object.assign(input, value.input);
    delete input.file;
    break;
  }
  case 'confluence_attachment_upload': {
    const attachments = normalizeAttachmentFiles(input, projectRoot, limits, snapshots);
    Object.assign(input, attachments.input);
    delete input.file;
    delete input.attachmentFiles;
    break;
  }
  case 'confluence_move':
  case 'confluence_delete':
  case 'confluence_comment_delete':
  case 'confluence_property_delete':
  case 'confluence_attachment_delete':
  case 'confluence_version_delete':
    break;
  default:
    throw makeError('OPERATION_NOT_ALLOWED', `Confluence operation "${operation}" is not allowed.`);
  }

  return Object.freeze(input);
}

function validateAndNormalizePayload(operation, input, projectRoot, limits = DEFAULT_LIMITS) {
  const snapshots = [];
  const normalized = normalizePayloadForOperation(operation, input, projectRoot, limits, snapshots);
  return Object.freeze({
    input: normalized,
    fileSnapshots: Object.freeze(snapshots),
  });
}

function isCancelledResult(result) {
  return result === undefined || result === null || result === false;
}

function isAbortError(error) {
  return error?.name === 'AbortError' || error?.code === 'ABORT_ERR' || error?.code === 'ERR_ABORTED';
}

const openConfirmations = new WeakSet();

async function withConfirmation(ctx, action) {
  if (ctx?.mode !== 'tui' || ctx.hasUI !== true || !ctx.ui) {
    throw noUiError('Interactive Pi TUI is required for write confirmation.');
  }
  if (openConfirmations.has(ctx.ui)) {
    throw makeError('CONFIRMATION_BUSY', 'Another Confluence confirmation is open.');
  }
  openConfirmations.add(ctx.ui);
  try {
    return await action();
  } catch (error) {
    if (isAbortError(error)) throw cancellationError('Write confirmation was cancelled.');
    throw error;
  } finally {
    openConfirmations.delete(ctx.ui);
  }
}

function confirmWrite({ ctx, signal, title, message, phrase }) {
  return withConfirmation(ctx, async () => {
    const safeMessage = message.replace(/\p{Cc}|\p{Bidi_Control}/gu, ' ');
    if (phrase === undefined) {
      if (await ctx.ui.confirm(title, safeMessage, { signal }) === true) return;
      throw cancellationError('Write confirmation was cancelled.');
    }
    if (/\p{Cc}|\p{Bidi_Control}/u.test(phrase)) throw confirmationMismatchError('Confirmation phrase contains an unsupported control character.');
    // Pi's terminal input renderer does not display the placeholder.
    const response = await ctx.ui.input(
      `Confluence destructive confirmation\n${safeMessage}\nType exactly: ${phrase}`,
      undefined,
      { signal },
    );
    if (isCancelledResult(response)) throw cancellationError('Write confirmation was cancelled.');
    if (response !== phrase) throw confirmationMismatchError('Confirmation phrase did not match exactly.');
  });
}

module.exports = {
  DEFAULT_LIMITS,
  LIMIT_ENV,
  readWriteConfig,
  assertWriteEnabled,
  assertAllowedSpaces,
  resolveProjectInputFile,
  resolveProjectOutputPath,
  resolveProjectReadOutputPath,
  resolveProjectNewOutputFile,
  assertPiReadPath,
  snapshotFile,
  verifyFileSnapshots,
  validateAndNormalizePayload,
  withConfirmation,
  confirmWrite,
};
