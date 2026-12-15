import * as cli from '@actions/exec'
import * as core from '@actions/core'
import * as crypto from 'crypto'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import * as tc from '@actions/tool-cache'
import * as zlib from 'zlib'
import { pipeline } from 'stream/promises'

import checksums from './checksums.json'

// Updated by the update-coursier workflow, which expects this exact format
export const defaultVersion = '2.1.27'

// SHA-256 of the Coursier release assets, per version then per asset name. The update-coursier
// workflow regenerates it for the default version, from assets whose build provenance
// attestation it verified. Downloads of other versions (and of nightlies) aren't verified.
const pinnedChecksums: { [version: string]: { [asset: string]: string } | undefined } = checksums

// Coursier versions are made of a numeric release part, like "2.1.25", optionally followed by
// qualifiers, like "-M3" or "-RC1". Milestones come before release candidates, which come before
// the corresponding release, and extra qualifiers come after the ones they extend ("2.1.25-M3-1"
// comes after "2.1.25-M3"). (We would have used coursier.core.Version, but it's not on npm.)
// Each qualifier is ranked, then compared within its rank.
type Qualifier = [rank: number, value: number | string]
const releaseRank = 3

function parseQualifier(token: string): Qualifier {
  const milestone = /^M(\d+)$/i.exec(token)
  if (milestone) return [0, parseInt(milestone[1], 10)]
  const releaseCandidate = /^RC(\d+)$/i.exec(token)
  if (releaseCandidate) return [1, parseInt(releaseCandidate[1], 10)]
  if (/^\d+$/.test(token)) return [4, parseInt(token, 10)]
  return [2, token]
}

function parseCoursierVersion(version: string): {
  release: number[]
  qualifiers: Qualifier[]
} {
  const match = /^(\d+(?:\.\d+)*)(?:[.-]([0-9A-Za-z.-]+))?$/.exec(version)
  if (!match) throw new Error(`Invalid Coursier version: ${version}`)
  return {
    release: match[1].split('.').map(part => parseInt(part, 10)),
    qualifiers: (match[2] ?? '').split(/[.-]/).filter(Boolean).map(parseQualifier),
  }
}

function compareQualifiers(a: Qualifier, b: Qualifier): number {
  if (a[0] !== b[0]) return Math.sign(a[0] - b[0])
  if (typeof a[1] === 'number' && typeof b[1] === 'number') return Math.sign(a[1] - b[1])
  return a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0
}

export function compareCoursierVersions(a: string, b: string): number {
  const aVersion = parseCoursierVersion(a)
  const bVersion = parseCoursierVersion(b)
  const releaseLength = Math.max(aVersion.release.length, bVersion.release.length)
  for (let i = 0; i < releaseLength; i++) {
    const comparison = Math.sign((aVersion.release[i] ?? 0) - (bVersion.release[i] ?? 0))
    if (comparison !== 0) return comparison
  }
  const qualifiersLength = Math.max(aVersion.qualifiers.length, bVersion.qualifiers.length)
  for (let i = 0; i < qualifiersLength; i++) {
    // No qualifier at all means a release, ranked between pre-releases and post-releases.
    // A missing extra qualifier comes before any other.
    const missing: Qualifier = i === 0 ? [releaseRank, 0] : [-1, 0]
    const comparison = compareQualifiers(
      aVersion.qualifiers[i] ?? missing,
      bVersion.qualifiers[i] ?? missing,
    )
    if (comparison !== 0) return comparison
  }
  return 0
}

// Nightly builds are published under the fixed tag "nightly" (no "v" prefix).
// See https://github.com/coursier/coursier/releases/tag/nightly
export function getReleaseTag(version: string): string {
  return version === 'nightly' ? 'nightly' : `v${version}`
}

// Coursier release versions, like "2.1.27" or "2.1.25-M3" (the same pattern as the
// update-coursier workflow). Validating the version matters, as it ends up in download URLs
// and tool cache paths.
const versionRegex = /^[0-9]+(\.[0-9]+)+([.-][0-9A-Za-z.-]+)?$/

// Validates the version input, returning the Coursier version to install ('' for the default
// one). A leading "v", as in the release tags, is accepted and dropped.
export function parseVersionInput(input: string): string {
  const value = input.trim()
  if (!value || value === 'nightly') return value
  const version = /^v[0-9]/.test(value) ? value.slice(1) : value
  if (!versionRegex.test(version)) {
    throw new Error(
      `Invalid version value: ${value}. Expected a Coursier version, such as ${defaultVersion}, or nightly`,
    )
  }
  return version
}

export function useVirtusLabRepo(version: string, platform: string, arch: string): boolean {
  return (
    version !== 'nightly' &&
    arch === 'arm64' &&
    ((platform === 'darwin' && compareCoursierVersions(version, '2.1.16') < 0) ||
      (platform === 'linux' && compareCoursierVersions(version, '2.1.25-M3') < 0))
  )
}

export function getCoursierArchitecture(arch: string): string {
  if (arch === 'x64') {
    return 'x86_64'
  } else if (arch === 'arm64') {
    return 'aarch64'
  } else {
    // 'arm' is 32-bit ARM, which can't run the aarch64 launchers
    throw new Error(
      `Coursier does not have native launchers for the ${arch} architecture. If Java is installed, use a JVM launcher (launcher: thin or launcher: assembly) instead`,
    )
  }
}

async function execOutput(
  cmd: string,
  args: string[],
  env?: { [key: string]: string },
): Promise<string> {
  // Decode the output as a whole, as a multi-byte character can span two chunks
  const chunks: Buffer[] = []
  const options: cli.ExecOptions = {
    listeners: {
      stdout: (data: Buffer) => {
        chunks.push(data)
      },
    },
  }
  if (env) {
    options.env = env
  }
  await cli.exec(cmd, args, options)
  return Buffer.concat(chunks).toString('utf8').trim()
}

async function sha256(filePath: string): Promise<string> {
  const hash = crypto.createHash('sha256')
  for await (const chunk of fs.createReadStream(filePath)) {
    hash.update(chunk)
  }
  return hash.digest('hex')
}

export function checkChecksumRequirement(
  version: string,
  required: boolean,
  checksums: { [version: string]: unknown } = pinnedChecksums,
): void {
  if (required && !Object.hasOwn(checksums, version)) {
    const pinned = Object.keys(checksums).join(', ')
    throw new Error(
      `requireChecksum is enabled, but there are no pinned checksums for Coursier ${version} (pinned versions: ${pinned}). Use one of those versions, or leave version empty to use the default one.`,
    )
  }
}

// Registers a temporary file or directory, to be removed once done with it. Returns its path.
type TempPaths = (path: string) => string

// Runs f, then removes the temporary files and directories it registered, whether it
// succeeded or not. tc.cacheFile / tc.cacheDir copy what they cache, so the downloaded files
// aren't needed once cached.
async function withTempPaths<T>(f: (temp: TempPaths) => Promise<T>): Promise<T> {
  const paths: string[] = []
  try {
    return await f(p => {
      paths.push(p)
      return p
    })
  } finally {
    for (const p of paths.reverse()) {
      try {
        fs.rmSync(p, { recursive: true, force: true })
      } catch (error: unknown) {
        core.debug(`Could not remove ${p}: ${error instanceof Error ? error.message : error}`)
      }
    }
  }
}

async function downloadVerified(url: string, csVersion: string, temp: TempPaths): Promise<string> {
  core.info(`Downloading ${url}`)
  const filePath = temp(await tc.downloadTool(url))
  const asset = url.slice(url.lastIndexOf('/') + 1)
  const versionChecksums = Object.hasOwn(pinnedChecksums, csVersion)
    ? pinnedChecksums[csVersion]
    : undefined
  if (!versionChecksums) {
    core.info(`No pinned checksums for Coursier ${csVersion}, not verifying ${asset}`)
    return filePath
  }
  const expected = Object.hasOwn(versionChecksums, asset) ? versionChecksums[asset] : undefined
  const actual = await sha256(filePath)
  if (actual !== expected) {
    throw new Error(
      expected
        ? `Checksum mismatch for ${url}: expected SHA-256 ${expected}, got ${actual}`
        : `No pinned checksum for ${asset} of Coursier ${csVersion}`,
    )
  }
  core.info(`Verified SHA-256 of ${asset}`)
  return filePath
}

// Validates a launcher input, and lower-cases it, as are the names of all Coursier launchers
export function validateLauncher(name: 'launcher' | 'preferredLauncher', input: string): string {
  const value = input.trim()
  if (value && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)) {
    throw new Error(`Invalid ${name} value: ${value}`)
  }
  return value.toLowerCase()
}

function launcherInput(name: 'launcher' | 'preferredLauncher'): string {
  return validateLauncher(name, core.getInput(name))
}

// The Coursier launcher to install
export type Launcher =
  | { kind: 'jvm'; type: 'thin' | 'assembly' }
  // flavor is '' for the default launcher (on Windows ARM64, the jpackage distribution
  // cs-aarch64-pc-win32-jvm.zip, see downloadCoursier). With fallbackToDefault (from
  // preferredLauncher), the default launcher is installed if that flavor doesn't exist.
  | { kind: 'native'; flavor: string; fallbackToDefault: boolean }

// Decides which launcher to install from the (validated) launcher inputs
export function parseLauncher(
  launcher: string,
  preferredLauncher: string,
  useContainerImage: boolean,
): Launcher {
  const jvmLaunchers = ['thin', 'jvm', 'assembly']
  if (jvmLaunchers.includes(preferredLauncher)) {
    throw new Error(
      `preferredLauncher only accepts native launcher flavors; use launcher for the JVM launcher "${preferredLauncher}"`,
    )
  }
  if (launcher && preferredLauncher) {
    throw new Error('launcher and preferredLauncher cannot both be set')
  }
  if (jvmLaunchers.includes(launcher)) {
    return { kind: 'jvm', type: launcher === 'assembly' ? 'assembly' : 'thin' }
  }
  if (launcher) return { kind: 'native', flavor: launcher, fallbackToDefault: false }
  if (preferredLauncher)
    return { kind: 'native', flavor: preferredLauncher, fallbackToDefault: true }
  // Keep the old flag working, but let either of the new inputs take precedence
  return { kind: 'native', flavor: useContainerImage ? 'container' : '', fallbackToDefault: false }
}

interface Config {
  csVersion: string
  releaseTag: string
  launcher: Launcher
  extraJvmArgs: string[]
  disableDefaultRepos: boolean
  customRepositories: string[]
  requireChecksum: boolean
  // Lines of the mirror file (see parseMirrors)
  mirrors: string[]
  jvm: string
  jvmIndex: string
  apps: string[]
}

function readConfig(): Config {
  const csVersion = parseVersionInput(core.getInput('version')) || defaultVersion
  const releaseTag = getReleaseTag(csVersion)

  const requiredLauncher = launcherInput('launcher')
  const preferredLauncher = launcherInput('preferredLauncher')
  const useContainerImage = core.getBooleanInput('useContainerImage')
  const launcher = parseLauncher(requiredLauncher, preferredLauncher, useContainerImage)
  if (useContainerImage) {
    core.warning(
      requiredLauncher || preferredLauncher
        ? 'useContainerImage is deprecated, and ignored as launcher or preferredLauncher is set'
        : 'useContainerImage is deprecated; use launcher: container instead',
    )
  }

  // Keep the trailing newline of YAML block scalars (see parseExtraJvmArgs)
  const extraJvmArgs = parseExtraJvmArgs(core.getInput('extraJvmArgs', { trimWhitespace: false }))

  const disableDefaultRepos = core.getBooleanInput('disableDefaultRepos')

  const customRepositories = parseCustomRepositories(core.getInput('customRepositories'))

  const requireChecksum = core.getBooleanInput('requireChecksum')

  const mirrors = parseMirrors(core.getInput('mirrors'))

  const apps = core.getInput('apps').split(/\s+/).filter(Boolean)

  return {
    csVersion,
    releaseTag,
    launcher,
    extraJvmArgs,
    disableDefaultRepos,
    customRepositories,
    requireChecksum,
    mirrors,
    jvm: core.getInput('jvm'),
    jvmIndex: core.getInput('jvm-index'),
    apps,
  }
}

// Wrapper scripts running a coursier JAR with the java of JAVA_HOME (or the one on the PATH)
export function unixJarWrapper(jarName: string): string {
  // Like the preamble of the thin launcher, pass the -J-… args to java
  return `#!/bin/sh
# Runs ${jarName}, passing -J-… args to java, like the other Coursier launchers
if [ -n "$JAVA_HOME" ]; then java="$JAVA_HOME/bin/java"; else java=java; fi
nargs=$#
for arg do
  case "$arg" in
    -J-*) set -- "$@" "\${arg#-J}" ;;
  esac
done
set -- "$@" -jar "$(dirname "$0")/${jarName}"
i=0
for arg do
  i=$((i + 1))
  if [ "$i" -gt "$nargs" ]; then break; fi
  case "$arg" in
    -J-*) ;;
    *) set -- "$@" "$arg" ;;
  esac
done
shift "$nargs"
exec "$java" "$@"
`
}

export function windowsJarWrapper(jarName: string): string {
  return [
    '@echo off',
    'setlocal',
    'set "JAVA=java"',
    'if defined JAVA_HOME set "JAVA=%JAVA_HOME%\\bin\\java"',
    `"%JAVA%" -jar "%~dp0${jarName}" %*`,
    '',
  ].join('\r\n')
}

// The java command, from JAVA_HOME if it's set
function javaCommand(): string {
  const javaHome = process.env.JAVA_HOME
  const java = process.platform === 'win32' ? 'java.exe' : 'java'
  return javaHome ? path.join(javaHome, 'bin', java) : java
}

async function downloadJvmCoursier(
  config: Config,
  launcherType: 'thin' | 'assembly',
  temp: TempPaths,
): Promise<{ path: string; isDir: boolean }> {
  const baseUrl = `https://github.com/coursier/coursier/releases/download/${config.releaseTag}`

  if (launcherType === 'assembly') {
    const url = `${baseUrl}/coursier.jar`
    const jarDownloaded = await downloadVerified(url, config.csVersion, temp)
    const tempDir = temp(fs.mkdtempSync(path.join(os.tmpdir(), 'cs-assembly-')))
    fs.copyFileSync(jarDownloaded, path.join(tempDir, 'coursier.jar'))

    if (process.platform === 'win32') {
      fs.writeFileSync(path.join(tempDir, 'cs.bat'), windowsJarWrapper('coursier.jar'))
    } else {
      const wrapperPath = path.join(tempDir, 'cs')
      fs.writeFileSync(wrapperPath, unixJarWrapper('coursier.jar'))
      fs.chmodSync(wrapperPath, 0o755)
    }
    return { path: tempDir, isDir: true }
  }

  const url = `${baseUrl}/coursier`
  const filePath = await downloadVerified(url, config.csVersion, temp)
  if (process.platform !== 'win32') {
    fs.chmodSync(filePath, 0o755)
    return { path: filePath, isDir: false }
  }

  const tempDir = temp(fs.mkdtempSync(path.join(os.tmpdir(), 'cs-thin-')))
  fs.copyFileSync(filePath, path.join(tempDir, 'coursier'))
  fs.writeFileSync(path.join(tempDir, 'cs.bat'), windowsJarWrapper('coursier'))
  return { path: tempDir, isDir: true }
}

async function installJvmCoursier(
  config: Config,
  launcherType: 'thin' | 'assembly',
): Promise<string> {
  const toolName = `cs-${launcherType}`
  const csCached =
    tc.find(toolName, config.csVersion) ||
    (await withTempPaths(async temp => {
      const downloaded = await downloadJvmCoursier(config, launcherType, temp)
      return downloaded.isDir
        ? await tc.cacheDir(downloaded.path, toolName, config.csVersion)
        : await tc.cacheFile(downloaded.path, 'cs', toolName, config.csVersion)
    }))
  core.addPath(csCached)
  return csCached
}

// Returns the URL of the native launcher archive for the given platform / architecture.
// launcher is the launcher flavor ('' for the default one), appended as a suffix.
export function coursierDownloadUrl(
  version: string,
  platform: string,
  arch: string,
  launcher: string,
): string {
  const repository = useVirtusLabRepo(version, platform, arch)
    ? 'https://github.com/VirtusLab/coursier-m1'
    : 'https://github.com/coursier/coursier'
  const baseUrl = `${repository}/releases/download/${getReleaseTag(version)}/cs-${getCoursierArchitecture(arch)}`
  const launcherSuffix = launcher ? `-${launcher}` : ''
  switch (platform) {
    case 'linux':
      return `${baseUrl}-pc-linux${launcherSuffix}.gz`
    case 'darwin':
      return `${baseUrl}-apple-darwin${launcherSuffix}.gz`
    case 'win32':
      return `${baseUrl}-pc-win32${launcherSuffix}.zip`
    default:
      throw new Error(
        `Unsupported platform: ${platform} (supported platforms: linux, darwin, win32)`,
      )
  }
}

async function downloadCoursier(
  config: Config,
  launcher: string,
  temp: TempPaths,
): Promise<{ path: string; isDir: boolean }> {
  // Windows ARM64 has no GraalVM native image; the default artifact is the jpackage JVM distribution
  // (cs-aarch64-pc-win32-jvm.zip), which embeds a runtime under app/ and runtime/.
  const isWindowsArm64 = process.platform === 'win32' && process.arch === 'arm64'
  const effectiveLauncher = launcher || (isWindowsArm64 ? 'jvm' : '')
  const url = coursierDownloadUrl(
    config.csVersion,
    process.platform,
    process.arch,
    effectiveLauncher,
  )
  const downloaded = await downloadVerified(url, config.csVersion, temp)

  if (process.platform !== 'win32') {
    const csBinary = await gunzip(downloaded, temp)
    fs.chmodSync(csBinary, 0o755)
    return { path: csBinary, isDir: false }
  }

  // Expand-Archive (used by tc.extractZip on some Windows setups) requires a .zip extension
  const archive = temp(`${downloaded}.zip`)
  fs.renameSync(downloaded, archive)
  // extracted where the download was
  const destDir = temp(await tc.extractZip(archive, downloaded))
  if (isWindowsArm64 && effectiveLauncher === 'jvm') {
    // jpackage layout: cs.exe plus app/ and runtime/ — keep the full tree.
    if (!fs.existsSync(path.join(destDir, 'cs.exe'))) {
      throw new Error(`cs.exe not found at the root of ${url}`)
    }
    return { path: destDir, isDir: true }
  }
  // The launcher of a flavor may be named after it, or not
  const baseName = `cs-${getCoursierArchitecture(process.arch)}-pc-win32`
  const exeNames = [
    ...(effectiveLauncher ? [`${baseName}-${effectiveLauncher}.exe`] : []),
    `${baseName}.exe`,
  ]
  const entries = fs.readdirSync(destDir, { recursive: true, encoding: 'utf8' })
  const exe = exeNames
    .map(exeName => entries.find(entry => path.basename(entry) === exeName))
    .find(entry => entry !== undefined)
  if (!exe) throw new Error(`${exeNames.join(' or ')} not found in ${url}`)
  return { path: path.join(destDir, exe), isDir: false }
}

// Whether the HTTP status of a failed download means that the release asset doesn't exist.
// Other errors, such as rate limiting (429), timeouts (408) or proxy authentication (407),
// don't tell whether a launcher flavor exists.
export function isMissingAssetStatus(status: number | undefined): boolean {
  return status === 404 || status === 410
}

// Installs a native launcher flavor ('' for the default one) in the tool cache, unless it's
// already there, and returns its directory there
async function cacheNativeLauncher(config: Config, launcher: string): Promise<string> {
  const toolName = launcher ? `cs-launcher-${launcher}` : 'cs'
  const previous = tc.find(toolName, config.csVersion)
  if (previous) return previous

  const binaryName = process.platform === 'win32' ? 'cs.exe' : 'cs'
  return withTempPaths(async temp => {
    const downloaded = await downloadCoursier(config, launcher, temp)
    return downloaded.isDir
      ? await tc.cacheDir(downloaded.path, toolName, config.csVersion)
      : await tc.cacheFile(downloaded.path, binaryName, toolName, config.csVersion)
  })
}

// Installs a native launcher, and returns the directory it was installed to
async function installNativeCoursier(
  config: Config,
  launcher: { flavor: string; fallbackToDefault: boolean },
): Promise<string> {
  let csCached: string
  try {
    csCached = await cacheNativeLauncher(config, launcher.flavor)
  } catch (error: unknown) {
    if (
      launcher.fallbackToDefault &&
      error instanceof tc.HTTPError &&
      isMissingAssetStatus(error.httpStatusCode)
    ) {
      core.warning(
        `Preferred Coursier launcher "${launcher.flavor}" is not available (HTTP ${error.httpStatusCode}); falling back to the default launcher`,
      )
      csCached = await cacheNativeLauncher(config, '')
    } else {
      throw error
    }
  }
  core.addPath(csCached)
  return csCached
}

// JVM options accepted in extraJvmArgs (after removing the optional -J prefix): system properties,
// and memory / GC options. Anything else would be passed to cs as is or make no sense here.
// (property names may contain hyphens, as in -Dorg.slf4j.simpleLogger.log.my-lib)
const propertyArgRegex = /^-D[a-zA-Z][\w-]*(\.[a-zA-Z0-9][\w-]*)*(=.*)?$/
const memoryArgRegex = /^-X(mx|ms|ss)\d+[kmgtKMGT]?$/
const advancedArgRegex = /^-XX:([+-][a-zA-Z]\w*|[a-zA-Z]\w*=\S+)$/
// -XX: options running commands, which the allowlist is meant to keep out, like -javaagent
const commandArgRegex = /^-XX:On(OutOfMemory)?Error=/

function isValidJvmArg(arg: string): boolean {
  return (
    [propertyArgRegex, memoryArgRegex, advancedArgRegex].some(regex => regex.test(arg)) &&
    !commandArgRegex.test(arg)
  )
}

// Parses the extraJvmArgs input into -J-prefixed args, only accepting -D system properties,
// -Xmx / -Xms / -Xss and -XX: options. Multi-line input has one arg per line (so that property
// values can contain spaces), otherwise args are separated by whitespace. A single line ending
// with a newline, as given by a YAML block scalar (extraJvmArgs: |), is split on whitespace
// too, unless that gives invalid args: it's then a single arg, whose value has spaces.
export function parseExtraJvmArgs(
  input: string,
  warn: (message: string) => void = core.warning,
): string[] {
  const lines = input
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
  if (!lines.length) return []
  let multiLine = lines.length > 1
  let rawArgs = multiLine ? lines : lines[0].split(/\s+/)
  if (!multiLine && input.includes('\n') && !rawArgs.every(raw => isValidJvmArg(stripJ(raw)))) {
    multiLine = true
    rawArgs = lines
  }
  return rawArgs.map(raw => {
    const arg = stripJ(raw)
    if (!isValidJvmArg(arg)) {
      throw new Error(
        `Invalid JVM argument: ${raw}. Expected -D<key>[=<value>], -Xmx<size>, -Xms<size>, -Xss<size> ` +
          'or -XX:<option>, optionally prefixed with -J (e.g. -Dhttps.proxyHost=proxy.example.com or -Xmx2g)',
      )
    }
    // Catch args written on the same line, as with the space-separated form
    if (multiLine && /\s-(J-)?(D|X)/.test(arg)) {
      warn(
        `extraJvmArgs: "${raw}" is passed as a single argument, as each line of a multi-line extraJvmArgs is one argument`,
      )
    }
    return `-J${arg}`
  })
}

function stripJ(raw: string): string {
  return raw.startsWith('-J') ? raw.slice(2) : raw
}

// Quotes an arg for JAVA_TOOL_OPTIONS, which splits on whitespace but honors '…' and "…"
// quotes (with no escape character, but quoted parts can be concatenated, as in a shell)
export function quoteJavaToolOption(arg: string): string {
  if (/^[^\s'"]+$/.test(arg)) return arg
  return arg
    .split('"')
    .map(part => `"${part}"`)
    .join(`'"'`)
}

// Returns a copy of env, with options appended to JAVA_TOOL_OPTIONS. Environment variable names
// are case-insensitive on Windows, unlike the keys of the copy: other spellings of the name are
// merged into JAVA_TOOL_OPTIONS, rather than being passed alongside it.
export function envWithJavaToolOptions(
  env: { [key: string]: string | undefined },
  options: string,
  platform: string,
): { [key: string]: string } {
  const name = 'JAVA_TOOL_OPTIONS'
  const isName = (key: string): boolean =>
    platform === 'win32' ? key.toUpperCase() === name : key === name
  const result: { [key: string]: string } = {}
  const existing: string[] = []
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue
    if (isName(key)) existing.push(value)
    else result[key] = value
  }
  result[name] = [...existing, options].filter(Boolean).join(' ')
  return result
}

// Splits the customRepositories input on '|' and newlines, dropping empty entries
// (so that a trailing '|' or newline doesn't end up as an empty -r argument)
export function parseCustomRepositories(input: string): string[] {
  return input
    .split(/[|\n]/)
    .map(repo => repo.trim())
    .filter(Boolean)
}

// Decompresses a .gz file next to it, and returns the decompressed file path
async function gunzip(archive: string, temp: TempPaths): Promise<string> {
  const dest = temp(`${archive}-cs`)
  await pipeline(fs.createReadStream(archive), zlib.createGunzip(), fs.createWriteStream(dest))
  return dest
}

// How to run the installed launcher
interface Coursier {
  // Run via `java <JVM args> -jar <jar>`: JVM launchers (whose cs.bat wrapper on Windows doesn't
  // handle -J args)
  jar?: string
  // The Windows ARM64 jpackage launcher (cs-aarch64-pc-win32-jvm.zip) does not support
  // GraalVM-style -J flags; they are treated as application args and break CLI parsing.
  // Extra JVM args are passed via JAVA_TOOL_OPTIONS instead.
  usesJavaToolOptions: boolean
  // GraalVM native launchers handle -J-D args themselves, and ignore other -J args with a warning
  // (their memory settings can't be changed at runtime), so only -D args are passed to them
  propertiesOnly: boolean
}

async function installCoursier(config: Config): Promise<Coursier> {
  const { launcher } = config
  if (launcher.kind === 'jvm') {
    const jvmLauncherPath = await installJvmCoursier(config, launcher.type)
    if (launcher.type === 'assembly') {
      return {
        jar: path.join(jvmLauncherPath, 'coursier.jar'),
        usesJavaToolOptions: false,
        propertiesOnly: false,
      }
    }
    // The thin launcher is a JAR too, with a shell script preamble on Unix
    return {
      jar: path.join(jvmLauncherPath, process.platform === 'win32' ? 'coursier' : 'cs'),
      usesJavaToolOptions: false,
      propertiesOnly: false,
    }
  }

  const csCached = await installNativeCoursier(config, launcher)
  // The jpackage distribution (the default launcher on Windows ARM64) bundles its Java runtime
  // under runtime/, unlike GraalVM native launchers
  const usesJavaToolOptions =
    process.platform === 'win32' && fs.existsSync(path.join(csCached, 'runtime'))
  const ignored = usesJavaToolOptions ? [] : config.extraJvmArgs.filter(arg => !isPropertyArg(arg))
  if (ignored.length) {
    core.warning(
      `Ignoring extraJvmArgs ${ignored.map(arg => arg.slice(2)).join(' ')}: native Coursier launchers only accept -D Java properties. Use a JVM launcher (launcher: thin) to pass other JVM options.`,
    )
  }
  return { usesJavaToolOptions, propertiesOnly: !usesJavaToolOptions }
}

function isPropertyArg(arg: string): boolean {
  return arg.startsWith('-J-D')
}

// Builds the arguments of a cs command. The repository options, when given, go right after the
// command name: cs java stops parsing its own options at the first one it doesn't know (such
// as -version, passed to java), so options after it would never reach cs. Commands like
// cs version or cs --help don't take repository options at all.
export function csCommandArgs(
  command: string,
  args: string[],
  repositories?: { disableDefaultRepos: boolean; customRepositories: string[] },
): string[] {
  const repositoryArgs = repositories
    ? [
        ...(repositories.disableDefaultRepos ? ['--no-default'] : []),
        ...repositories.customRepositories.flatMap(repo => ['-r', repo]),
      ]
    : []
  return [command, ...repositoryArgs, ...args]
}

// Runs a cs command, with the extraJvmArgs. withRepositories adds the repository options
// (customRepositories / disableDefaultRepos), for the commands that download things.
async function cs(
  config: Config,
  coursier: Coursier,
  command: string,
  args: string[] = [],
  withRepositories = false,
): Promise<string> {
  const extraJvmArgs = coursier.propertiesOnly
    ? config.extraJvmArgs.filter(isPropertyArg)
    : config.extraJvmArgs
  const csArgs = csCommandArgs(command, args, withRepositories ? config : undefined)

  if (coursier.jar) {
    return execOutput(javaCommand(), [
      ...extraJvmArgs.map(arg => arg.slice(2)),
      '-jar',
      coursier.jar,
      ...csArgs,
    ])
  }

  if (coursier.usesJavaToolOptions && extraJvmArgs.length) {
    const toolOptions = extraJvmArgs.map(arg => quoteJavaToolOption(arg.slice(2))).join(' ')
    const env = envWithJavaToolOptions(process.env, toolOptions, process.platform)
    return execOutput('cs', csArgs, env)
  }

  return execOutput('cs', [...extraJvmArgs, ...csArgs])
}

// Turns the from=to lines of the mirrors input into mirror.properties lines
export function parseMirrors(mirrorsInput: string): string[] {
  const entries = mirrorsInput
    .split('\n')
    .map(line => line.trim())
    .filter(line => line && !line.startsWith('#'))

  const lines: string[] = []
  entries.forEach((entry, idx) => {
    const eq = entry.indexOf('=')
    if (eq < 0) {
      throw new Error(`Invalid mirror entry (expected from=to): ${entry}`)
    }
    const from = entry.slice(0, eq).trim()
    const to = entry.slice(eq + 1).trim()
    if (!from || !to) {
      throw new Error(`Invalid mirror entry (empty side): ${entry}`)
    }
    const prefix = `setupActionMirror${idx}`
    // backslashes are escape characters in .properties files
    lines.push(`${prefix}.from=${from.replaceAll('\\', '\\\\')}`)
    lines.push(`${prefix}.to=${to.replaceAll('\\', '\\\\')}`)
  })
  return lines
}

// Content of the mirror file of the action: the content of the user's COURSIER_EXTRA_MIRRORS
// file, if any, then the lines of the mirrors input
export function mirrorsFileContent(userContent: string | undefined, lines: string[]): string {
  // The blank line ends the last line of the user's file, even if it ends with a backslash
  // (which would make our first line a continuation of it)
  const prefix = userContent ? userContent.replace(/\r?\n?$/, '\n\n') : ''
  return prefix + lines.join('\n') + '\n'
}

function isSamePath(a: string, b: string): boolean {
  const caseInsensitive = process.platform === 'win32' || process.platform === 'darwin'
  const normalize = (p: string): string => {
    const resolved = path.resolve(p)
    return caseInsensitive ? resolved.toLowerCase() : resolved
  }
  return normalize(a) === normalize(b)
}

// Internal variables, keeping track of the mirror file of the action and of the original
// COURSIER_EXTRA_MIRRORS of the user across runs of the action in a job
const actionMirrorsFileVar = 'COURSIER_SETUP_ACTION_MIRRORS_FILE'
const userMirrorsFileVar = 'COURSIER_SETUP_ACTION_USER_EXTRA_MIRRORS'

function writeMirrorsFile(lines: string[]): void {
  if (!lines.length) return
  const entryCount = lines.length / 2

  // Write to a file we own rather than to the user's coursier config directory (whose
  // location is platform-specific, and which may already have a mirror.properties),
  // and point coursier at it via COURSIER_EXTRA_MIRRORS, read on top of the default files.
  const runnerTemp = process.env.RUNNER_TEMP
  const mirrorDir = runnerTemp
    ? path.join(runnerTemp, 'coursier-setup-action')
    : fs.mkdtempSync(path.join(os.tmpdir(), 'coursier-setup-action-'))
  fs.mkdirSync(mirrorDir, { recursive: true })
  const mirrorFile = path.join(mirrorDir, 'mirror.properties')

  // COURSIER_EXTRA_MIRRORS only accepts a single file, so if the user already set it,
  // keep their mirrors by copying their file's content into ours. If it's the file of a
  // previous run of the action, use the user's file that run used, if any, so that the
  // mirrors of that run are replaced, and the user's ones kept.
  const existing = process.env.COURSIER_EXTRA_MIRRORS || undefined
  const previousActionFile = process.env[actionMirrorsFileVar]
  const isActionFile =
    existing !== undefined &&
    (isSamePath(existing, mirrorFile) ||
      (!!previousActionFile && isSamePath(existing, previousActionFile)))
  const userFile = isActionFile ? process.env[userMirrorsFileVar] || undefined : existing
  let userContent: string | undefined
  if (userFile) {
    try {
      userContent = fs.readFileSync(userFile, 'utf8')
      core.info(`Including mirrors from existing COURSIER_EXTRA_MIRRORS file ${userFile}`)
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error)
      core.warning(
        `Could not read existing COURSIER_EXTRA_MIRRORS file ${userFile}, its mirrors will be ignored: ${msg}`,
      )
    }
  }

  // Mirror URLs may contain credentials
  fs.writeFileSync(mirrorFile, mirrorsFileContent(userContent, lines), { mode: 0o600 })
  fs.chmodSync(mirrorFile, 0o600)
  // also updates process.env, so that our own cs invocations see it
  core.exportVariable('COURSIER_EXTRA_MIRRORS', mirrorFile)
  core.exportVariable(actionMirrorsFileVar, mirrorFile)
  core.exportVariable(userMirrorsFileVar, userFile ?? '')
  core.info(
    `Wrote ${entryCount} mirror entr${entryCount === 1 ? 'y' : 'ies'} to ${mirrorFile} (exported as COURSIER_EXTRA_MIRRORS)`,
  )
}

// Decides whether the "Install JVM" step keeps a pre-existing JAVA_HOME. It's kept only when
// the jvm input is empty and JAVA_HOME contains a java launcher. A stale JAVA_HOME (common on
// self-hosted runners, or after a runner image update) is reported via invalidJavaHome, whether
// the jvm input is set or not, so that it can be ignored, and Coursier's default JVM gets
// installed instead. We fall back rather than fail: the user didn't ask for a specific JVM, so
// any working one fulfils the request, and failing would break workflows that worked before
// over an environment issue they may not control.
export function checkExistingJavaHome(
  jvmInput: string,
  javaHome: string | undefined,
  platform: string,
  isExecutableFile: (p: string) => boolean,
): { keep: true; javaHome: string } | { keep: false; invalidJavaHome?: string } {
  if (!javaHome) return { keep: false }
  const java = path.join(javaHome, 'bin', platform === 'win32' ? 'java.exe' : 'java')
  if (!isExecutableFile(java)) return { keep: false, invalidJavaHome: javaHome }
  return jvmInput ? { keep: false } : { keep: true, javaHome }
}

function isExecutableFile(p: string): boolean {
  try {
    if (!fs.statSync(p).isFile()) return false
    if (process.platform !== 'win32') fs.accessSync(p, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

export async function run(): Promise<void> {
  try {
    const config = readConfig()
    checkChecksumRequirement(config.csVersion, config.requireChecksum)
    writeMirrorsFile(config.mirrors)

    const existingJavaHome = checkExistingJavaHome(
      config.jvm,
      process.env.JAVA_HOME,
      process.platform,
      isExecutableFile,
    )
    if (!existingJavaHome.keep && existingJavaHome.invalidJavaHome) {
      const message = `JAVA_HOME is set to ${existingJavaHome.invalidJavaHome}, but no java launcher was found under its bin directory`
      if (config.jvm) core.info(`${message}, ignoring it`)
      else
        core.warning(
          `${message}. Ignoring it, and installing Coursier's default JVM instead (set the jvm input to pick a specific JVM).`,
        )
      // Don't let our own cs invocations (JVM launchers, or cs picking a "system" JVM) use
      // the stale value. JAVA_HOME is exported again once the JVM is installed.
      delete process.env.JAVA_HOME
    }

    const coursier = await core.group('Install Coursier', async () => {
      const coursier = await installCoursier(config)
      await cs(config, coursier, '--help')
      let installedVersion = ''
      try {
        installedVersion = await cs(config, coursier, 'version')
      } catch (error: unknown) {
        core.debug(`cs version failed: ${error instanceof Error ? error.message : String(error)}`)
      }
      if (!/^\S+$/.test(installedVersion)) {
        core.warning(
          `Could not get the installed Coursier version from "cs version", reporting ${config.csVersion} instead`,
        )
        installedVersion = config.csVersion
      }
      core.setOutput('cs-version', installedVersion)
      return coursier
    })

    await core.group('Install JVM', async () => {
      const jvmArg = config.jvm ? ['--jvm', config.jvm] : []
      const jvmIndexArg = config.jvmIndex ? ['--jvm-index', config.jvmIndex] : []
      if (existingJavaHome.keep) {
        core.info(`skipping, JVM is already installed in ${existingJavaHome.javaHome}`)
        if (config.jvmIndex) {
          core.warning(
            'jvm-index is ignored, as the JVM of JAVA_HOME is used (set the jvm input to install a JVM from that index)',
          )
        }
        core.setOutput('java-home', existingJavaHome.javaHome)
      } else {
        // Install the JVM with cs java-home, then run its java ourselves, rather than with
        // cs java -version: the java process would inherit the JAVA_TOOL_OPTIONS we may pass to
        // cs (Windows ARM64), whose JVM options may not suit that JVM.
        const javaArgs = [...jvmArg, ...jvmIndexArg]
        const csJavaHome = await cs(config, coursier, 'java-home', javaArgs, true)
        if (!csJavaHome || !path.isAbsolute(csJavaHome)) {
          throw new Error(`Unexpected output of cs java-home: "${csJavaHome}"`)
        }
        const java = path.join(
          csJavaHome,
          'bin',
          process.platform === 'win32' ? 'java.exe' : 'java',
        )
        await cli.exec(java, ['-version'])
        core.exportVariable('JAVA_HOME', csJavaHome)
        core.addPath(path.join(csJavaHome, 'bin'))
        core.setOutput('java-home', csJavaHome)
      }
    })

    await core.group('Install Apps', async () => {
      const { apps } = config
      if (apps.length) {
        const coursierBinDir = path.join(os.homedir(), 'cs', 'bin')
        await cs(
          config,
          coursier,
          'install',
          ['--install-dir', coursierBinDir, '--contrib', ...apps],
          true,
        )
        // Only once the apps are installed, so that a failure leaves the environment of
        // later steps untouched
        core.exportVariable('COURSIER_BIN_DIR', coursierBinDir)
        core.addPath(coursierBinDir)
        core.setOutput('cs-bin-dir', coursierBinDir)
      }
    })
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error)
    core.setFailed(msg)
  }
}
