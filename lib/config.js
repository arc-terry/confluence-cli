const fs = require('fs');
const path = require('path');
const os = require('os');
const inquirer = require('inquirer');
const chalk = require('chalk');

const DEFAULT_PROFILE = 'default';

let _configDir = null;

function resolveConfigDir() {
  // Explicit override via environment variable
  if (process.env.CONFLUENCE_CONFIG_DIR) {
    return process.env.CONFLUENCE_CONFIG_DIR;
  }

  const legacy = path.join(os.homedir(), '.confluence-cli');
  const xdgHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  const xdg = path.join(xdgHome, 'confluence-cli');

  // If legacy dir already exists and XDG does not, keep using it for backwards compatibility
  if (fs.existsSync(legacy) && !fs.existsSync(xdg)) {
    return legacy;
  }

  // XDG exists OR neither exists (fresh install) — use XDG
  return xdg;
}

function getConfigDir() {
  if (!_configDir) _configDir = resolveConfigDir();
  return _configDir;
}

function getConfigFile() {
  return path.join(getConfigDir(), 'config.json');
}

// Eagerly resolve once for convenience exports
const CONFIG_DIR = getConfigDir();
const CONFIG_FILE = getConfigFile();

const AUTH_CHOICES = [
  { name: 'Basic (credentials)', value: 'basic' },
  { name: 'Bearer token', value: 'bearer' },
  { name: 'Client certificate (mTLS)', value: 'mtls' },
  { name: 'Cookie (Enterprise SSO)', value: 'cookie' },
  { name: 'None (auth injected by reverse proxy)', value: 'none' }
];

const AUTH_TYPES = ['basic', 'bearer', 'mtls', 'cookie', 'none'];

const { VALID_LINK_STYLES } = require('./link-style');
const { normalizePlantumlFormat, VALID_PLANTUML_FORMATS } = require('./plantuml-format');
const { readPiPermissionFile, PiPermissionConfigError } = require('./pi/permission-config-file');
const { normalizePiPermissions } = require('./pi/permission-policy');
const { lookupNetrc, getNetrcPath } = require('./netrc');
const {
  isKeychainSupported,
  getKeychainToken,
  setKeychainToken,
  describeKeychainItem,
} = require('./keychain');
const { isJsonMode } = require('./output');

const normalizeLinkStyle = (rawValue, source) => {
  if (rawValue === undefined || rawValue === null || rawValue === '') {
    return undefined;
  }
  const value = String(rawValue).trim().toLowerCase();
  if (VALID_LINK_STYLES.includes(value)) {
    return value;
  }
  const label = source ? `${source} ` : '';
  if (!isJsonMode()) {
    console.error(chalk.yellow(
      `⚠ Invalid linkStyle ${label}"${rawValue}"; valid values: ${VALID_LINK_STYLES.join(', ')}. Falling back to the default (smart on Cloud, plain otherwise).`
    ));
  }
  return undefined;
};

const isValidProfileName = (name) => /^[a-zA-Z0-9_-]+$/.test(name);

const requiredInput = (label) => (input) => {
  if (!input || !input.trim()) {
    return `${label} is required`;
  }
  return true;
};

const PROTOCOL_CHOICES = [
  { name: 'HTTPS (recommended)', value: 'https' },
  { name: 'HTTP', value: 'http' }
];

const normalizeProtocol = (rawValue) => {
  const normalized = (rawValue || '').trim().toLowerCase();
  if (normalized === 'http' || normalized === 'https') {
    return normalized;
  }
  return 'https';
};

// Reduce a domain to its bare lowercase host: strip the scheme and everything
// from the first slash onward.
const extractHost = (rawValue) => {
  return (rawValue || '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '')
    .toLowerCase();
};

// Normalize a domain into the authority used to build the base URL: strip the
// scheme and any trailing slashes but preserve a context path.
const normalizeDomainForBaseUrl = (rawValue) => {
  return (rawValue || '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');
};

const normalizeAuthType = (rawValue, hasEmail) => {
  const normalized = (rawValue || '').trim().toLowerCase();
  if (AUTH_TYPES.includes(normalized)) {
    return normalized;
  }
  return hasEmail ? 'basic' : 'bearer';
};

const trimOptional = (value) => {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed || undefined;
};

const isValidSiteUrl = (value) => {
  try {
    const url = new URL(value);
    return /^https?:\/\//i.test(value) && ['http:', 'https:'].includes(url.protocol)
      && Boolean(url.hostname) && !url.username && !url.password && !url.search && !url.hash;
  } catch {
    return false;
  }
};

const normalizeSiteUrl = (rawValue, source) => {
  const value = trimOptional(rawValue);
  if (!value || isValidSiteUrl(value)) return value;
  if (!isJsonMode()) {
    console.error(chalk.yellow(
      `⚠ Invalid siteUrl ${source}; expected an absolute HTTP(S) URL without credentials, query, or fragment. Ignoring this value.`
    ));
  }
  return undefined;
};

const normalizeMtlsConfig = (mtls) => {
  if (!mtls) {
    return undefined;
  }

  const normalized = {
    caCert: trimOptional(mtls.caCert),
    clientCert: trimOptional(mtls.clientCert),
    clientKey: trimOptional(mtls.clientKey),
  };

  if (!normalized.caCert && !normalized.clientCert && !normalized.clientKey) {
    return undefined;
  }

  return normalized;
};

const validateMtlsConfig = (mtls, labelPrefix = 'mTLS') => {
  const normalized = normalizeMtlsConfig(mtls);
  if (!normalized) {
    return [`${labelPrefix} requires a client certificate and client key.`];
  }

  const errors = [];
  if (!normalized.clientCert) {
    errors.push(`${labelPrefix} requires a client certificate.`);
  } else if (!fs.existsSync(normalized.clientCert)) {
    errors.push(`${labelPrefix} client certificate file not found: ${normalized.clientCert}`);
  }
  if (!normalized.clientKey) {
    errors.push(`${labelPrefix} requires a client key.`);
  } else if (!fs.existsSync(normalized.clientKey)) {
    errors.push(`${labelPrefix} client key file not found: ${normalized.clientKey}`);
  }
  if (normalized.caCert && !fs.existsSync(normalized.caCert)) {
    errors.push(`${labelPrefix} CA certificate file not found: ${normalized.caCert}`);
  }
  return errors;
};

const validateMtlsProtocol = (protocol) => {
  if (normalizeProtocol(protocol) === 'http') {
    return 'mTLS authentication requires HTTPS and is not compatible with HTTP.';
  }
  return null;
};

// Validate a resolved auth configuration (post-normalization).
// Returns error messages only; callers format source-specific hints.
const validateAuthConfig = (auth, mtlsSourceLabel) => {
  const errors = [];

  if (auth.authType === 'none') {
    return errors;
  }

  if (auth.authType === 'basic' && !auth.email) {
    errors.push('Basic authentication requires an email address or username.');
  }

  if (auth.authType === 'cookie' && !auth.cookie) {
    errors.push('Cookie authentication requires a cookie value.');
  }

  if (auth.authType !== 'mtls' && auth.authType !== 'cookie' && !auth.token) {
    errors.push('Bearer or basic authentication requires a token.');
  }

  if (auth.authType === 'mtls') {
    errors.push(...validateMtlsConfig(auth.mtls, mtlsSourceLabel));
    const protocolError = validateMtlsProtocol(auth.protocol);
    if (protocolError) {
      errors.push(protocolError);
    }
  }

  return errors;
};

/**
 * Build an inquirer question for an mTLS file path prompt.
 * @param {string} name       - answer key (e.g. 'tlsClientCert')
 * @param {string} message    - prompt text
 * @param {boolean} required  - whether the field is mandatory
 * @param {Function} [whenFn] - optional custom `when` predicate; defaults to authType === 'mtls'
 */
const mtlsCertQuestion = (name, message, required, whenFn) => ({
  type: 'input',
  name,
  message,
  when: whenFn || ((responses) => responses.authType === 'mtls'),
  validate: (input) => {
    const value = (input || '').trim();
    if (!value) {
      return required ? `${message.replace(/:$/, '')} is required for mTLS.` : true;
    }
    if (!fs.existsSync(value)) {
      return `File not found: ${value}`;
    }
    return true;
  }
});

const inferApiPath = (domain) => {
  const host = extractHost(domain);
  if (host.endsWith('.atlassian.net')) {
    return '/wiki/rest/api';
  }

  return '/rest/api';
};

const normalizeApiPath = (rawValue, domain) => {
  const trimmed = (rawValue || '').trim();

  if (!trimmed) {
    return inferApiPath(domain);
  }

  if (!trimmed.startsWith('/')) {
    throw new Error('Confluence API path must start with "/".');
  }

  const withoutTrailing = trimmed.replace(/\/+$/, '');
  return withoutTrailing || inferApiPath(domain);
};

// Read config file with backward compatibility for old flat format
function readConfigFile({ throwOnError = false } = {}) {
  if (!fs.existsSync(CONFIG_FILE)) {
    return null;
  }

  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));

    // Detect old flat format (has domain at top level, no profiles key)
    if (raw.domain && !raw.profiles) {
      const profile = {
        domain: raw.domain,
        protocol: raw.protocol,
        apiPath: raw.apiPath,
        token: raw.token,
        authType: raw.authType
      };
      if (Object.hasOwn(raw, 'batchTrashDataCenter')) profile.batchTrashDataCenter = raw.batchTrashDataCenter;
      const mtls = normalizeMtlsConfig(raw.mtls);
      if (mtls) {
        profile.mtls = mtls;
      }
      if (raw.email) {
        profile.email = raw.email;
      }
      if (raw.cookie) {
        profile.cookie = raw.cookie;
      }
      if (raw.siteUrl) {
        profile.siteUrl = raw.siteUrl;
      }
      return {
        activeProfile: DEFAULT_PROFILE,
        profiles: { [DEFAULT_PROFILE]: profile }
      };
    }

    return raw;
  } catch (error) {
    if (throwOnError) throw error;
    console.error(chalk.yellow(`⚠ Failed to parse config file at ${CONFIG_FILE}: ${error.message}`));
    console.error(chalk.yellow('  Run "confluence init" to recreate it.'));
    return null;
  }
}

// Write the full multi-profile config structure
function saveConfigFile(data) {
  if (!fs.existsSync(CONFIG_DIR)) {
    fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  } else {
    fs.chmodSync(CONFIG_DIR, 0o700);
  }
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.chmodSync(CONFIG_FILE, 0o600);
}

// Helper function to validate CLI-provided options
const validateCliOptions = (options) => {
  const errors = [];

  if (options.domain && (typeof options.domain !== 'string' || !options.domain.trim())) {
    errors.push('--domain cannot be empty');
  }

  if (options.siteUrl !== undefined && (typeof options.siteUrl !== 'string' || !options.siteUrl.trim())) {
    errors.push('--site-url cannot be empty');
  } else if (options.siteUrl !== undefined && !isValidSiteUrl(options.siteUrl.trim())) {
    errors.push('--site-url must be an absolute HTTP(S) URL without credentials, query, or fragment');
  }

  if (options.token !== undefined && (typeof options.token !== 'string' || !options.token.trim())) {
    errors.push('--token cannot be empty');
  }

  if (options.email && (typeof options.email !== 'string' || !options.email.trim())) {
    errors.push('--email cannot be empty');
  }

  if (options.apiPath) {
    if (typeof options.apiPath !== 'string' || !options.apiPath.startsWith('/')) {
      errors.push('--api-path must start with "/"');
    } else {
      // Validate API path format
      try {
        normalizeApiPath(options.apiPath, options.domain || 'example.com');
      } catch (error) {
        errors.push(`--api-path is invalid: ${error.message}`);
      }
    }
  }

  if (options.protocol && (typeof options.protocol !== 'string' || !['http', 'https'].includes(options.protocol.toLowerCase()))) {
    errors.push('--protocol must be "http" or "https"');
  }

  if (options.authType && (typeof options.authType !== 'string' || !AUTH_TYPES.includes(options.authType.toLowerCase()))) {
    errors.push('--auth-type must be "basic", "bearer", "mtls", "cookie", or "none"');
  }

  // Check if basic auth is provided with email
  const normAuthType = (typeof options.authType === 'string' && options.authType)
    ? normalizeAuthType(options.authType, Boolean(options.email))
    : null;
  if (normAuthType === 'basic' && !options.email) {
    errors.push('--email is required when using basic authentication (use your username for on-premise)');
  }

  if (normAuthType === 'mtls') {
    validateMtlsConfig(options.mtls, '--auth-type mtls').forEach((error) => {
      errors.push(error);
    });
    const protocolError = validateMtlsProtocol(options.protocol);
    if (protocolError) {
      errors.push(protocolError);
    }
  }

  if (options.cookie !== undefined && (typeof options.cookie !== 'string' || !options.cookie.trim())) {
    errors.push('--cookie cannot be empty');
  }

  if (options.storeTokenInKeychain && !isKeychainSupported()) {
    errors.push(process.platform === 'darwin'
      ? '--keychain is disabled by CONFLUENCE_KEYCHAIN'
      : '--keychain is only available on macOS');
  }

  if (options.storeTokenInKeychain && normAuthType && !['basic', 'bearer'].includes(normAuthType)) {
    errors.push('--keychain only applies to basic or bearer authentication');
  }

  if (normAuthType === 'none' && options.cookie !== undefined && options.cookie.trim()) {
    errors.push('--cookie cannot be combined with --auth-type "none" (credentials are injected by the reverse proxy)');
  }

  return errors;
};

// Helper function to save configuration with validation
const saveConfig = (configData, profileName) => {
  const config = {
    domain: normalizeDomainForBaseUrl(configData.domain),
    protocol: normalizeProtocol(configData.protocol),
    apiPath: normalizeApiPath(configData.apiPath, configData.domain),
    authType: configData.authType
  };

  const trimmedToken = configData.token ? configData.token.trim() : '';
  const keychainLogin = configData.authType === 'basic' && configData.email
    ? configData.email.trim()
    : undefined;
  let storedInKeychain = false;

  if (trimmedToken && configData.storeTokenInKeychain) {
    // Keep the token out of config.json: write it to the macOS Keychain and
    // leave the profile without a `token` so getConfig() falls back to it.
    const { replaced } = setKeychainToken({ host: extractHost(config.domain), login: keychainLogin, token: trimmedToken });
    storedInKeychain = true;
    if (replaced) {
      console.log(chalk.yellow('⚠ Replaced an existing Keychain item for this host; any other profile using it now gets the new token.'));
    }
  } else if (trimmedToken) {
    config.token = trimmedToken;
  }

  if (configData.authType === 'basic' && configData.email) {
    config.email = configData.email.trim();
  }

  const siteUrl = trimOptional(configData.siteUrl);
  if (siteUrl) {
    config.siteUrl = siteUrl;
  }

  // Persist the cookie regardless of authType so it can be combined with
  // basic/bearer/mtls auth (e.g. a reverse-proxy session cookie alongside an
  // application-level token) — mirrors how getConfig() already reads it back.
  if (configData.cookie) {
    config.cookie = configData.cookie.trim();
  }

  const mtls = normalizeMtlsConfig(configData.mtls);
  if (mtls) {
    config.mtls = mtls;
  }

  if (configData.readOnly) {
    config.readOnly = true;
  }

  if (configData.allowInsecureHttp) {
    config.allowInsecureHttp = true;
  }

  // Read existing config file (or create new structure)
  const fileData = readConfigFile() || { activeProfile: DEFAULT_PROFILE, profiles: {} };

  // Guard against a pre-existing config file in an unrecognized/legacy shape that
  // has no usable `profiles` object (e.g. an old flat config that readConfigFile
  // could not migrate). Without this, the assignment below throws
  // "Cannot set properties of undefined (setting 'default')".
  if (!fileData.profiles || typeof fileData.profiles !== 'object') {
    fileData.profiles = {};
  }

  const targetProfile = profileName || fileData.activeProfile || DEFAULT_PROFILE;
  fileData.profiles[targetProfile] = config;

  // If this is the first profile, make it active
  if (!fileData.activeProfile || !fileData.profiles[fileData.activeProfile]) {
    fileData.activeProfile = targetProfile;
  }

  saveConfigFile(fileData);

  console.log(chalk.green('✅ Configuration saved successfully!'));
  if (profileName) {
    console.log(`Profile: ${chalk.cyan(targetProfile)}`);
  }
  console.log(`Config file location: ${chalk.gray(CONFIG_FILE)}`);
  if (storedInKeychain) {
    console.log(`🔐 Token stored in the macOS Keychain (${describeKeychainItem({ host: extractHost(config.domain), login: keychainLogin })}), not in config.json.`);
  }
  console.log(chalk.yellow('\n💡 Tip: You can regenerate this config anytime by running "confluence init"'));
};

// Helper function to prompt for missing values
const promptForMissingValues = async (providedValues, { storeTokenInKeychain = false, allowInsecureHttp = false } = {}) => {
  const questions = [];

  // Protocol question
  if (!providedValues.protocol) {
    questions.push({
      type: 'list',
      name: 'protocol',
      message: 'Protocol:',
      choices: PROTOCOL_CHOICES,
      default: 'https'
    });
  }

  // HTTP opt-in question (only when protocol resolves to http and the CLI
  // flag wasn't already passed)
  if (!allowInsecureHttp) {
    questions.push({
      type: 'confirm',
      name: 'allowInsecureHttp',
      message: 'HTTP sends credentials in plaintext. Allow HTTP for this profile?',
      default: false,
      when: (responses) => (providedValues.protocol || responses.protocol) === 'http'
    });
  }

  // Domain question
  if (!providedValues.domain) {
    questions.push({
      type: 'input',
      name: 'domain',
      message: 'Confluence domain (e.g., yourcompany.atlassian.net):',
      validate: requiredInput('Domain')
    });
  }

  // API Path question
  if (!providedValues.apiPath) {
    questions.push({
      type: 'input',
      name: 'apiPath',
      message: 'REST API path (Cloud: /wiki/rest/api, Server: /rest/api):',
      default: (responses) => inferApiPath(providedValues.domain || responses.domain),
      validate: (input, responses) => {
        const value = (input || '').trim();
        if (!value) {
          return true;
        }
        if (!value.startsWith('/')) {
          return 'API path must start with "/"';
        }
        try {
          const domain = providedValues.domain || responses.domain;
          normalizeApiPath(value, domain);
          return true;
        } catch (error) {
          return error.message;
        }
      }
    });
  }

  // Auth Type question
  const hasEmail = Boolean(providedValues.email);
  if (!providedValues.authType) {
    questions.push({
      type: 'list',
      name: 'authType',
      message: 'Authentication method:',
      choices: AUTH_CHOICES,
      default: hasEmail ? 'basic' : 'bearer'
    });
  }

  // Email question (conditional on authType)
  if (!providedValues.email) {
    questions.push({
      type: 'input',
      name: 'email',
      message: 'Email / username:',
      when: (responses) => {
        const authType = providedValues.authType || responses.authType;
        return authType === 'basic';
      },
      validate: requiredInput('Email / username')
    });
  }

  // Token question
  if (!providedValues.token) {
    questions.push({
      type: 'password',
      name: 'token',
      message: 'API token / password (optional, can be left blank):',
      when: (responses) => {
        const authType = providedValues.authType || responses.authType;
        return authType !== 'mtls' && authType !== 'cookie' && authType !== 'none';
      }
    });
    // Offer the macOS Keychain when a token was just typed in and --keychain
    // was not already given.
    questions.push({
      type: 'confirm',
      name: 'storeTokenInKeychain',
      message: 'Store the token in the macOS Keychain instead of config.json?',
      default: false,
      when: (responses) => !storeTokenInKeychain
        && isKeychainSupported()
        && Boolean(responses.token && responses.token.trim())
    });
  }

  // Cookie question (Enterprise SSO)
  if (!providedValues.cookie) {
    questions.push({
      type: 'password',
      name: 'cookie',
      message: 'Cookie (format: "name=value" or "name=value; name2=value2"):',
      when: (responses) => {
        const authType = providedValues.authType || responses.authType;
        return authType === 'cookie';
      },
      validate: requiredInput('Cookie')
    });
  }

  // mTLS certificate path questions
  const mtls = normalizeMtlsConfig(providedValues.mtls);
  const mtlsWhen = (responses) => {
    const authType = providedValues.authType || responses.authType;
    return authType === 'mtls';
  };
  if (!mtls || !mtls.clientCert) {
    questions.push(mtlsCertQuestion('tlsClientCert', 'Path to client certificate file (PEM):', true, mtlsWhen));
  }
  if (!mtls || !mtls.clientKey) {
    questions.push(mtlsCertQuestion('tlsClientKey', 'Path to client key file (PEM):', true, mtlsWhen));
  }
  if (!mtls || !mtls.caCert) {
    questions.push(mtlsCertQuestion('tlsCaCert', 'Path to CA certificate file (PEM, optional):', false, mtlsWhen));
  }

  if (questions.length === 0) {
    return providedValues;
  }

  const answers = await inquirer.prompt(questions);
  return { ...providedValues, ...answers };
};

// Resolve a token from ~/.netrc as a fallback for basic/bearer auth. Matches the
// entry by host and, for basic auth, by email (login).
//
// Returns { token, attempted } where `attempted` reports whether a netrc lookup
// actually ran (basic/bearer with a resolvable host).
const resolveNetrcToken = (authType, domain, email) => {
  if (authType !== 'basic' && authType !== 'bearer') {
    return { token: undefined, attempted: false };
  }
  const host = extractHost(domain);
  if (!host) {
    return { token: undefined, attempted: false };
  }
  const login = authType === 'basic' ? email : undefined;
  const entry = lookupNetrc({ machine: host, login });
  return { token: entry ? entry.password : undefined, attempted: true };
};

// Resolve a token from the macOS Keychain as a fallback for basic/bearer auth.
// Same matching rules as .netrc: by host and, for basic auth, by email (login).
const resolveKeychainToken = (authType, domain, email) => {
  if (authType !== 'basic' && authType !== 'bearer') {
    return { token: undefined, attempted: false };
  }
  const host = extractHost(domain);
  if (!host) {
    return { token: undefined, attempted: false };
  }
  const login = authType === 'basic' ? email : undefined;
  return getKeychainToken({ host, login });
};

async function initConfig(cliOptions = {}) {
  const profileName = cliOptions.profile;
  const storeTokenInKeychain = Boolean(cliOptions.keychain);

  // Validate profile name if provided
  if (profileName && !isValidProfileName(profileName)) {
    console.error(chalk.red('❌ Invalid profile name. Use only letters, numbers, hyphens, and underscores.'));
    process.exit(1);
  }

  const readOnly = cliOptions.readOnly || false;
  const allowInsecureHttp = Boolean(cliOptions.allowInsecureHttp);

  // Extract provided values from CLI options.
  // Normalize authType up front so downstream case-insensitive checks
  // (hasRequiredValues, prompt `when` predicates) work for values like
  // `--auth-type COOKIE` or `--auth-type MTLS`.
  const providedValues = {
    protocol: cliOptions.protocol,
    domain: cliOptions.domain,
    siteUrl: cliOptions.siteUrl,
    apiPath: cliOptions.apiPath,
    authType: (typeof cliOptions.authType === 'string' && cliOptions.authType)
      ? cliOptions.authType.trim().toLowerCase()
      : cliOptions.authType,
    email: cliOptions.email,
    token: cliOptions.token,
    cookie: cliOptions.cookie,
    mtls: cliOptions.mtls || {
      caCert: cliOptions.tlsCaCert,
      clientCert: cliOptions.tlsClientCert,
      clientKey: cliOptions.tlsClientKey,
    }
  };

  // Check if any CLI options were provided
  const hasCliOptions = Object.values(providedValues).some(v => v) || storeTokenInKeychain;

  if (!hasCliOptions) {
    // Interactive mode: no CLI options provided
    console.log(chalk.blue('🚀 Confluence CLI Configuration'));
    if (profileName) {
      console.log(`Profile: ${chalk.cyan(profileName)}`);
    }
    console.log('Please provide your Confluence connection details:\n');

    const answers = await inquirer.prompt([
      {
        type: 'list',
        name: 'protocol',
        message: 'Protocol:',
        choices: PROTOCOL_CHOICES,
        default: 'https'
      },
      {
        type: 'confirm',
        name: 'allowInsecureHttp',
        message: 'HTTP sends credentials in plaintext. Allow HTTP for this profile?',
        default: false,
        when: (responses) => responses.protocol === 'http'
      },
      {
        type: 'input',
        name: 'domain',
        message: 'Confluence domain (e.g., yourcompany.atlassian.net):',
        validate: requiredInput('Domain')
      },
      {
        type: 'input',
        name: 'apiPath',
        message: 'REST API path (Cloud: /wiki/rest/api, Server: /rest/api):',
        default: (responses) => inferApiPath(responses.domain),
        validate: (input, responses) => {
          const value = (input || '').trim();
          if (!value) {
            return true;
          }
          if (!value.startsWith('/')) {
            return 'API path must start with "/"';
          }
          try {
            normalizeApiPath(value, responses.domain);
            return true;
          } catch (error) {
            return error.message;
          }
        }
      },
      {
        type: 'list',
        name: 'authType',
        message: 'Authentication method:',
        choices: AUTH_CHOICES,
        default: 'basic'
      },
      {
        type: 'input',
        name: 'email',
        message: 'Email / username:',
        when: (responses) => responses.authType === 'basic',
        validate: requiredInput('Email / username')
      },
      {
        type: 'password',
        name: 'token',
        message: 'API token / password (optional, can be left blank):',
        when: (responses) => responses.authType !== 'mtls' && responses.authType !== 'cookie' && responses.authType !== 'none'
      },
      {
        type: 'confirm',
        name: 'storeTokenInKeychain',
        message: 'Store the token in the macOS Keychain instead of config.json?',
        default: false,
        when: (responses) => !storeTokenInKeychain
          && isKeychainSupported()
          && Boolean(responses.token && responses.token.trim())
      },
      {
        type: 'password',
        name: 'cookie',
        message: 'Cookie (format: "name=value" or "name=value; name2=value2"):',
        when: (responses) => responses.authType === 'cookie',
        validate: requiredInput('Cookie')
      },
      mtlsCertQuestion('tlsClientCert', 'Path to client certificate file (PEM):', true),
      mtlsCertQuestion('tlsClientKey', 'Path to client key file (PEM):', true),
      mtlsCertQuestion('tlsCaCert', 'Path to CA certificate file (PEM, optional):', false)
    ]);

    const configData = { ...answers, readOnly, storeTokenInKeychain: storeTokenInKeychain || Boolean(answers.storeTokenInKeychain) };
    if (answers.authType === 'mtls') {
      configData.mtls = {
        clientCert: answers.tlsClientCert,
        clientKey: answers.tlsClientKey,
        caCert: answers.tlsCaCert || undefined,
      };
    }

    saveConfig(configData, profileName);
    return;
  }

  // Non-interactive or hybrid mode: CLI options provided
  // Validate provided options
  const validationErrors = validateCliOptions({ ...providedValues, storeTokenInKeychain });
  if (validationErrors.length > 0) {
    console.error(chalk.red('❌ Configuration Error:'));
    validationErrors.forEach(error => {
      console.error(chalk.red(`  • ${error}`));
    });
    process.exit(1);
  }

  // Check if all required values are provided for non-interactive mode
  // Non-interactive requires: domain, and one of:
  //   - authType === 'mtls' (certs via flags/env)
  //   - authType === 'cookie' + cookie
  //   - token + (authType or email) for basic/bearer
  const hasRequiredValues = Boolean(
    providedValues.domain &&
    (
      providedValues.authType === 'mtls'
      || providedValues.authType === 'none'
      || (providedValues.authType === 'cookie' && providedValues.cookie)
      || (
        providedValues.token &&
        (providedValues.authType || providedValues.email)
      )
    )
  );

  if (hasRequiredValues) {
    // Non-interactive mode: all required values provided
    try {
      // Infer authType if not provided
      let inferredAuthType = providedValues.authType;
      if (!inferredAuthType) {
        inferredAuthType = providedValues.email ? 'basic' : 'bearer';
      }

      const normalizedAuthType = normalizeAuthType(inferredAuthType, Boolean(providedValues.email));
      const normalizedDomain = providedValues.domain.trim();

      // Verify basic auth has email
      if (normalizedAuthType === 'basic' && !providedValues.email) {
        console.error(chalk.red('❌ Email is required for basic authentication'));
        process.exit(1);
      }

      if (
        normalizedAuthType !== 'mtls'
        && normalizedAuthType !== 'cookie'
        && normalizedAuthType !== 'none'
        && !providedValues.token
      ) {
        console.error(chalk.red('❌ Token is required for basic or bearer authentication'));
        process.exit(1);
      }

      if (normalizedAuthType === 'cookie' && !providedValues.cookie) {
        console.error(chalk.red('❌ Cookie is required for cookie authentication'));
        process.exit(1);
      }

      // Verify API path format if provided
      if (providedValues.apiPath) {
        normalizeApiPath(providedValues.apiPath, normalizedDomain);
      }

      const configData = {
        domain: normalizedDomain,
        siteUrl: providedValues.siteUrl,
        protocol: normalizeProtocol(providedValues.protocol),
        apiPath: providedValues.apiPath || inferApiPath(normalizedDomain),
        token: providedValues.token,
        authType: normalizedAuthType,
        email: providedValues.email,
        cookie: providedValues.cookie,
        mtls: providedValues.mtls,
        readOnly,
        allowInsecureHttp,
        storeTokenInKeychain
      };

      saveConfig(configData, profileName);
    } catch (error) {
      console.error(chalk.red(`❌ ${error.message}`));
      process.exit(1);
    }
    return;
  }

  // Hybrid mode: some values provided, prompt for the rest
  try {
    console.log(chalk.blue('🚀 Confluence CLI Configuration'));
    if (profileName) {
      console.log(`Profile: ${chalk.cyan(profileName)}`);
    }
    console.log('Completing configuration with interactive prompts:\n');

    const mergedValues = await promptForMissingValues(providedValues, { storeTokenInKeychain, allowInsecureHttp });

    // Normalize auth type
    mergedValues.authType = normalizeAuthType(mergedValues.authType, Boolean(mergedValues.email));

    // Build mTLS config from prompted values if needed
    if (mergedValues.authType === 'mtls') {
      mergedValues.mtls = normalizeMtlsConfig({
        clientCert: mergedValues.tlsClientCert || (mergedValues.mtls && mergedValues.mtls.clientCert),
        clientKey: mergedValues.tlsClientKey || (mergedValues.mtls && mergedValues.mtls.clientKey),
        caCert: mergedValues.tlsCaCert || (mergedValues.mtls && mergedValues.mtls.caCert),
      });
    }

    const useKeychain = storeTokenInKeychain || Boolean(mergedValues.storeTokenInKeychain);
    if (storeTokenInKeychain && !(mergedValues.token && mergedValues.token.trim())) {
      console.error(chalk.yellow('⚠ --keychain ignored: no token was provided for this profile.'));
    }
    saveConfig({
      ...mergedValues,
      readOnly,
      allowInsecureHttp: allowInsecureHttp || Boolean(mergedValues.allowInsecureHttp),
      storeTokenInKeychain: useKeychain
    }, profileName);
  } catch (error) {
    console.error(chalk.red(`❌ ${error.message}`));
    process.exit(1);
  }
}

// These overrides are not part of a saved profile binding. Do not silently
// ignore them and then let a later client's defaults change the connection.
const PI_UNSUPPORTED_ENV = [
  'CONFLUENCE_DOMAIN', 'CONFLUENCE_HOST', 'CONFLUENCE_API_TOKEN', 'CONFLUENCE_PASSWORD',
  'CONFLUENCE_EMAIL', 'CONFLUENCE_USERNAME', 'CONFLUENCE_AUTH_TYPE', 'CONFLUENCE_COOKIE',
  'CONFLUENCE_API_PATH', 'CONFLUENCE_PAGE_API', 'CONFLUENCE_PROTOCOL', 'CONFLUENCE_SITE_URL',
  'CONFLUENCE_TLS_CA_CERT', 'CONFLUENCE_TLS_CLIENT_CERT', 'CONFLUENCE_TLS_CLIENT_KEY',
  'CONFLUENCE_FORCE_CLOUD', 'CONFLUENCE_ALLOW_INSECURE_HTTP',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy',
  'NODE_USE_ENV_PROXY', 'NODE_TLS_REJECT_UNAUTHORIZED', 'NODE_EXTRA_CA_CERTS', 'NODE_USE_SYSTEM_CA',
  'SSL_CERT_FILE', 'SSL_CERT_DIR',
];

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const invalidPiConfig = () => new PiPermissionConfigError('INVALID_CONFIG');
const AMBIGUOUS_URL_PART = /[\s\p{Cc}\\?#]|(?:^|\/)(?:\.|%2e){1,2}(?=\/|$)/iu;

function readPiProfiles() {
  const data = readPiPermissionFile(CONFIG_FILE);
  if (!isRecord(data)) throw invalidPiConfig();
  if (!Object.hasOwn(data, 'profiles') && Object.hasOwn(data, 'domain') && trimOptional(data.domain)) {
    throw new PiPermissionConfigError('PROFILE_REQUIRED');
  }
  if (!Object.hasOwn(data, 'profiles') || !isRecord(data.profiles)
      || (Object.hasOwn(data, 'activeProfile') && !trimOptional(data.activeProfile))) {
    throw invalidPiConfig();
  }
  return data;
}

function checkPiProfile(profile) {
  if (!isRecord(profile) || !trimOptional(profile.domain)) throw invalidPiConfig();
  for (const key of ['protocol', 'apiPath', 'token', 'email', 'cookie', 'authType', 'siteUrl', 'linkStyle', 'plantumlFormat']) {
    if (Object.hasOwn(profile, key) && typeof profile[key] !== 'string') throw invalidPiConfig();
  }
  for (const key of ['readOnly', 'forceCloud', 'allowInsecureHttp']) {
    if (Object.hasOwn(profile, key) && typeof profile[key] !== 'boolean') throw invalidPiConfig();
  }
  if (Object.hasOwn(profile, 'mtls') && (!isRecord(profile.mtls)
      || Object.entries(profile.mtls).some(([key, value]) => !['caCert', 'clientCert', 'clientKey'].includes(key)
        || !trimOptional(value)))) throw invalidPiConfig();
  // Keep deployment attestation private; semantic checks belong to its consumer.
  if (Object.hasOwn(profile, 'batchTrashDataCenter')) {
    const pin = profile.batchTrashDataCenter;
    if (!isRecord(pin) || Object.keys(pin).length !== 2
        || !trimOptional(pin.apiBaseUrl) || !trimOptional(pin.version)) throw invalidPiConfig();
  }
  const protocol = trimOptional(profile.protocol)?.toLowerCase();
  const auth = trimOptional(profile.authType)?.toLowerCase();
  if ((protocol && !['http', 'https'].includes(protocol))
      || (protocol === 'http' && !profile.allowInsecureHttp)
      || (auth && (!AUTH_TYPES.includes(auth) || auth === 'none'))) throw invalidPiConfig();

  // Don't let URL parsing silently reinterpret a saved authority or API path.
  const domain = normalizeDomainForBaseUrl(profile.domain);
  const authority = domain.split('/')[0];
  const apiPath = trimOptional(profile.apiPath);
  if (!authority || authority.includes('@') || authority.endsWith(':') || AMBIGUOUS_URL_PART.test(domain)
      || (apiPath && (!apiPath.startsWith('/') || apiPath.startsWith('//') || AMBIGUOUS_URL_PART.test(apiPath)))) {
    throw invalidPiConfig();
  }
  new URL(`${protocol || 'https'}://${domain}`);

  // Reject invalid preferences before the normalizers can print raw diagnostics.
  const siteUrl = trimOptional(profile.siteUrl);
  const linkStyle = trimOptional(profile.linkStyle)?.toLowerCase();
  const plantumlFormat = trimOptional(profile.plantumlFormat)?.toLowerCase();
  if ((siteUrl && !isValidSiteUrl(siteUrl)) || (profile.linkStyle && !VALID_LINK_STYLES.includes(linkStyle))
      || (profile.plantumlFormat && !VALID_PLANTUML_FORMATS.includes(plantumlFormat))) throw invalidPiConfig();
}

function getConfig(profileName, { throwOnError = false, onResolvedProfile } = {}) {
  return resolveConfig(profileName, { throwOnError, onResolvedProfile });
}

function resolveConfig(profileName, { throwOnError, onResolvedProfile }, checked) {
  const envDomain = process.env.CONFLUENCE_DOMAIN || process.env.CONFLUENCE_HOST;
  const envToken = process.env.CONFLUENCE_API_TOKEN || process.env.CONFLUENCE_PASSWORD;
  const envEmail = process.env.CONFLUENCE_EMAIL || process.env.CONFLUENCE_USERNAME;
  // Normalize up front so env gating and inferredAuthType are case-insensitive
  // for values like CONFLUENCE_AUTH_TYPE=COOKIE / MTLS.
  const envAuthType = process.env.CONFLUENCE_AUTH_TYPE
    ? process.env.CONFLUENCE_AUTH_TYPE.trim().toLowerCase()
    : undefined;
  const envApiPath = process.env.CONFLUENCE_API_PATH;
  const envProtocol = process.env.CONFLUENCE_PROTOCOL;
  const envReadOnly = process.env.CONFLUENCE_READ_ONLY;
  const envAllowInsecureHttp = process.env.CONFLUENCE_ALLOW_INSECURE_HTTP;
  const envForceCloud = process.env.CONFLUENCE_FORCE_CLOUD;
  const envSiteUrl = checked ? undefined : normalizeSiteUrl(process.env.CONFLUENCE_SITE_URL, 'from CONFLUENCE_SITE_URL');
  const envLinkStyle = checked ? undefined : normalizeLinkStyle(process.env.CONFLUENCE_LINK_STYLE, 'from CONFLUENCE_LINK_STYLE');
  const envPlantumlFormat = checked ? undefined : normalizePlantumlFormat(process.env.CONFLUENCE_PLANTUML_FORMAT, 'from CONFLUENCE_PLANTUML_FORMAT');
  const envCookie = process.env.CONFLUENCE_COOKIE;
  const envMtls = normalizeMtlsConfig({
    caCert: process.env.CONFLUENCE_TLS_CA_CERT,
    clientCert: process.env.CONFLUENCE_TLS_CLIENT_CERT,
    clientKey: process.env.CONFLUENCE_TLS_CLIENT_KEY,
  });

  const hasEnvAuth = envToken
    || envAuthType === 'mtls' || envMtls
    || envAuthType === 'cookie' || envCookie
    || envAuthType === 'none';

  if (envDomain && hasEnvAuth) {
    if (checked) throw new PiPermissionConfigError('PROFILE_REQUIRED');
    const inferredAuthType = envAuthType
      || (envMtls && !envToken ? 'mtls' : undefined)
      || (envCookie && !envToken ? 'cookie' : undefined);
    const authType = normalizeAuthType(inferredAuthType, Boolean(envEmail));
    let apiPath;

    try {
      apiPath = normalizeApiPath(envApiPath, envDomain);
    } catch (error) {
      if (throwOnError) throw error;
      console.error(chalk.red(`❌ ${error.message}`));
      process.exit(1);
    }

    const authErrors = validateAuthConfig(
      { authType, token: envToken, email: envEmail, cookie: envCookie, mtls: envMtls, protocol: envProtocol },
      'CONFLUENCE_AUTH_TYPE=mtls'
    );
    if (authErrors.length > 0) {
      if (throwOnError) throw new Error(authErrors.join(' '));
      console.error(chalk.red(`❌ ${authErrors.join(' ')}`));
      if (authType === 'basic' && !envEmail) {
        console.log(chalk.yellow('Set CONFLUENCE_EMAIL (or CONFLUENCE_USERNAME for on-premise) or switch to bearer auth by setting CONFLUENCE_AUTH_TYPE=bearer.'));
      }
      if (authType === 'mtls' && !envMtls) {
        console.log(chalk.yellow('Set CONFLUENCE_TLS_CLIENT_CERT and CONFLUENCE_TLS_CLIENT_KEY. Optionally set CONFLUENCE_TLS_CA_CERT.'));
      }
      if (authType === 'cookie' && !envCookie) {
        console.log(chalk.yellow('Set CONFLUENCE_COOKIE with your session cookie (e.g., "JSESSIONID=...").'));
      }
      process.exit(1);
    }

    onResolvedProfile?.({ source: 'environment', profileName: null });
    return {
      domain: normalizeDomainForBaseUrl(envDomain),
      protocol: normalizeProtocol(envProtocol),
      apiPath,
      token: envToken ? envToken.trim() : undefined,
      email: envEmail ? envEmail.trim() : undefined,
      cookie: envCookie ? envCookie.trim() : undefined,
      authType,
      mtls: envMtls,
      readOnly: envReadOnly === 'true',
      forceCloud: envForceCloud === 'true',
      allowInsecureHttp: envAllowInsecureHttp === 'true',
      siteUrl: envSiteUrl,
      linkStyle: envLinkStyle,
      plantumlFormat: envPlantumlFormat
    };
  }

  // Resolve profile: explicit param > CONFLUENCE_PROFILE env var > activeProfile > default
  const envProfile = process.env.CONFLUENCE_PROFILE;
  if (checked && envProfile === '') throw new PiPermissionConfigError('PROFILE_REQUIRED');
  const resolvedProfileName = profileName || envProfile || null;

  if (checked && PI_UNSUPPORTED_ENV.some(key => process.env[key] !== undefined)) throw invalidPiConfig();
  const fileData = checked ? readPiProfiles() : readConfigFile({ throwOnError });

  if (!fileData) {
    if (throwOnError) throw new Error('No configuration found!');
    console.error(chalk.red('❌ No configuration found!'));
    console.log(chalk.yellow('Please run "confluence init" to set up your configuration.'));
    console.log(chalk.gray('Or set environment variables: CONFLUENCE_DOMAIN, CONFLUENCE_API_TOKEN (or CONFLUENCE_PASSWORD), CONFLUENCE_EMAIL (or CONFLUENCE_USERNAME), and optionally CONFLUENCE_API_PATH, CONFLUENCE_PROTOCOL.'));
    process.exit(1);
  }

  const targetProfile = resolvedProfileName || fileData.activeProfile || DEFAULT_PROFILE;
  if (checked && !Object.hasOwn(fileData.profiles, targetProfile)) {
    throw new PiPermissionConfigError('PROFILE_REQUIRED');
  }
  const storedConfig = fileData.profiles && fileData.profiles[targetProfile];

  if (checked) {
    checkPiProfile(storedConfig);
    if (checked.includeGrants) {
      try {
        checked.grants = normalizePiPermissions(Object.hasOwn(storedConfig, 'piPermissions') ? storedConfig.piPermissions : undefined);
      } catch {
        throw new PiPermissionConfigError('INVALID_POLICY');
      }
    }
    checked.profileName = targetProfile;
  }

  if (!storedConfig) {
    if (throwOnError) throw new Error(`Profile "${targetProfile}" not found!`);
    console.error(chalk.red(`❌ Profile "${targetProfile}" not found!`));
    const available = fileData.profiles ? Object.keys(fileData.profiles) : [];
    if (available.length > 0) {
      console.log(chalk.yellow(`Available profiles: ${available.join(', ')}`));
    }
    console.log(chalk.yellow('Run "confluence init --profile <name>" to create it, or "confluence profile list" to see available profiles.'));
    process.exit(1);
  }

  try {
    const trimmedDomain = normalizeDomainForBaseUrl(storedConfig.domain);
    let trimmedToken = trimOptional(storedConfig.token);
    const trimmedEmail = storedConfig.email ? storedConfig.email.trim() : undefined;
    const trimmedCookie = trimOptional(storedConfig.cookie);
    const authType = normalizeAuthType(storedConfig.authType, Boolean(trimmedEmail));
    const savedMtls = checked
      ? Object.assign(Object.create(null), Object.hasOwn(storedConfig, 'mtls') ? storedConfig.mtls : undefined)
      : storedConfig.mtls;
    const mtls = normalizeMtlsConfig(savedMtls);
    let apiPath;

    if (!trimmedDomain) {
      if (throwOnError) throw new Error('Configuration file is missing required values.');
      console.error(chalk.red('❌ Configuration file is missing required values.'));
      console.log(chalk.yellow('Run "confluence init" to refresh your settings.'));
      process.exit(1);
    }

    // Fall back to the macOS Keychain, then ~/.netrc, for the token when the
    // profile has none stored. Protected Pi loads never consult those separate
    // credential stores; their contents are not part of this saved observation.
    let keychainAttempted = false;
    let netrcAttempted = false;
    if (!checked && !trimmedToken) {
      const keychain = resolveKeychainToken(authType, trimmedDomain, trimmedEmail);
      trimmedToken = keychain.token;
      keychainAttempted = keychain.attempted;
    }
    if (!checked && !trimmedToken) {
      const netrc = resolveNetrcToken(authType, trimmedDomain, trimmedEmail);
      trimmedToken = netrc.token;
      netrcAttempted = netrc.attempted;
    }

    const authErrors = validateAuthConfig(
      { authType, token: trimmedToken, email: trimmedEmail, cookie: trimmedCookie, mtls, protocol: storedConfig.protocol },
      'mTLS authentication'
    );
    if (authErrors.length > 0) {
      if (throwOnError) throw new Error(authErrors.join(' '));
      console.error(chalk.red(`❌ ${authErrors.join(' ')}`));
      if (netrcAttempted && !trimmedToken) {
        const sources = [];
        if (keychainAttempted) {
          sources.push(`macOS Keychain item (${describeKeychainItem({ host: extractHost(trimmedDomain), login: authType === 'basic' ? trimmedEmail : undefined })})`);
        }
        sources.push(`${getNetrcPath()} entry for machine "${extractHost(trimmedDomain)}"`);
        console.log(chalk.yellow(`No profile token found, and no matching ${sources.join(' or ')}.`));
      }
      console.log(chalk.yellow('Please rerun "confluence init" to refresh your settings.'));
      process.exit(1);
    }

    try {
      apiPath = normalizeApiPath(storedConfig.apiPath, trimmedDomain);
    } catch (error) {
      if (throwOnError) throw error;
      console.error(chalk.red(`❌ ${error.message}`));
      console.log(chalk.yellow('Please rerun "confluence init" to update your API path.'));
      process.exit(1);
    }

    const readOnly = checked
      ? storedConfig.readOnly === true || ['1', 'true', 'yes', 'on'].includes(envReadOnly?.trim().toLowerCase())
      : envReadOnly !== undefined ? envReadOnly === 'true' : Boolean(storedConfig.readOnly);

    const forceCloud = !checked && envForceCloud !== undefined
      ? envForceCloud === 'true'
      : Boolean(storedConfig.forceCloud);

    const allowInsecureHttp = !checked && envAllowInsecureHttp !== undefined
      ? envAllowInsecureHttp === 'true'
      : Boolean(storedConfig.allowInsecureHttp);

    const linkStyle = envLinkStyle
      ?? normalizeLinkStyle(storedConfig.linkStyle, `in profile "${targetProfile}"`);

    const siteUrl = envSiteUrl ?? normalizeSiteUrl(storedConfig.siteUrl, `in profile "${targetProfile}"`);

    const plantumlFormat = envPlantumlFormat
      ?? normalizePlantumlFormat(storedConfig.plantumlFormat, `in profile "${targetProfile}"`);

    onResolvedProfile?.({ source: 'profile', profileName: targetProfile });
    return {
      domain: trimmedDomain,
      protocol: normalizeProtocol(storedConfig.protocol),
      apiPath,
      token: trimmedToken,
      email: trimmedEmail,
      cookie: trimmedCookie,
      authType,
      mtls,
      ...(Object.hasOwn(storedConfig, 'batchTrashDataCenter') ? { batchTrashDataCenter: storedConfig.batchTrashDataCenter } : {}),
      readOnly,
      forceCloud,
      allowInsecureHttp,
      siteUrl,
      linkStyle,
      plantumlFormat
    };
  } catch (error) {
    if (throwOnError) throw error;
    console.error(chalk.red('❌ Error reading configuration file:'), error.message);
    console.log(chalk.yellow('Please run "confluence init" to recreate your configuration.'));
    process.exit(1);
  }
}

// Internal synchronous resolver entries. Never return these private observations
// as tool results or send them across a process boundary.
function loadCheckedPiProfile(includeGrants) {
  try {
    const checked = { includeGrants };
    const config = resolveConfig(undefined, { throwOnError: true }, checked);
    if (config.mtls) Object.freeze(config.mtls);
    if (config.batchTrashDataCenter) Object.freeze(config.batchTrashDataCenter);
    return Object.freeze({ profileName: checked.profileName, ...(includeGrants ? { grants: checked.grants } : {}),
      config: Object.freeze(config), readOnly: config.readOnly });
  } catch (error) {
    if (error instanceof PiPermissionConfigError) throw error;
    // Resolver, filesystem, and URL parser diagnostics can contain secrets.
    throw invalidPiConfig();
  }
}

// Pi file guards only. Observe references without invoking the connection
// resolver, keychain/netrc fallback, or opening any TLS material.
function readPiCredentialReferences(file) {
  try {
    // Unlike existsSync, lstat distinguishes a missing file from a dangling
    // alias or access failure. A genuinely absent file names no references.
    if (!fs.lstatSync(file, { throwIfNoEntry: false })) return [];
    const data = readPiPermissionFile(file);
    if (!isRecord(data) || (Object.hasOwn(data, 'profiles') && !isRecord(data.profiles))) throw invalidPiConfig();
    const paths = new Set();
    for (const record of [data, ...Object.values(data.profiles ?? {})]) {
      if (!isRecord(record)) throw invalidPiConfig();
      if (!Object.hasOwn(record, 'mtls')) continue;
      if (!isRecord(record.mtls)) throw invalidPiConfig();
      for (const [key, value] of Object.entries(record.mtls)) {
        if (!['caCert', 'clientCert', 'clientKey'].includes(key) || typeof value !== 'string' || value.includes('\0')) {
          throw invalidPiConfig();
        }
        if (value.trim()) paths.add(value.trim());
      }
    }
    return [...paths];
  } catch {
    throw invalidPiConfig();
  }
}

function loadPiPermissionProfile() {
  return loadCheckedPiProfile(true);
}

function loadPiPermissionConnection() {
  // Same bounded, duplicate-aware read and checked connection resolution. A
  // pending map's semantics are deliberately considered only at startup/reload.
  return loadCheckedPiProfile(false);
}

function listProfiles() {
  const fileData = readConfigFile();
  if (!fileData || !fileData.profiles || Object.keys(fileData.profiles).length === 0) {
    return { activeProfile: null, profiles: [] };
  }
  return {
    activeProfile: fileData.activeProfile,
    profiles: Object.keys(fileData.profiles).map(name => ({
      name,
      active: name === fileData.activeProfile,
      domain: fileData.profiles[name].domain,
      readOnly: Boolean(fileData.profiles[name].readOnly)
    }))
  };
}

function setActiveProfile(profileName) {
  const fileData = readConfigFile();
  if (!fileData) {
    throw new Error('No configuration file found. Run "confluence init" first.');
  }
  if (!fileData.profiles || !fileData.profiles[profileName]) {
    const available = fileData.profiles ? Object.keys(fileData.profiles) : [];
    throw new Error(`Profile "${profileName}" not found. Available: ${available.join(', ')}`);
  }
  fileData.activeProfile = profileName;
  saveConfigFile(fileData);
}

function deleteProfile(profileName) {
  const fileData = readConfigFile();
  if (!fileData) {
    throw new Error('No configuration file found. Run "confluence init" first.');
  }
  if (!fileData.profiles || !fileData.profiles[profileName]) {
    throw new Error(`Profile "${profileName}" not found.`);
  }
  if (Object.keys(fileData.profiles).length === 1) {
    throw new Error('Cannot delete the only remaining profile.');
  }
  delete fileData.profiles[profileName];
  if (fileData.activeProfile === profileName) {
    fileData.activeProfile = Object.keys(fileData.profiles)[0];
  }
  saveConfigFile(fileData);
}

function _resetConfigDirCache() {
  _configDir = null;
}

module.exports = {
  initConfig,
  getConfig,
  loadPiPermissionProfile,
  loadPiPermissionConnection,
  readPiCredentialReferences,
  listProfiles,
  setActiveProfile,
  deleteProfile,
  isValidProfileName,
  getConfigDir,
  getConfigFile,
  _resetConfigDirCache,
  CONFIG_DIR,
  CONFIG_FILE,
  DEFAULT_PROFILE
};
