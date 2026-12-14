// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

// Configuration support

import { extension } from "./extension";
import * as launch from "./launch";
import * as logger from "./logger";
import * as make from "./make";
import * as ui from "./ui";
import * as util from "./util";
import * as vscode from "vscode";
import * as path from "path";
import * as telemetry from "./telemetry";

import * as nls from "vscode-nls";
nls.config({
  messageFormat: nls.MessageFormat.bundle,
  bundleFormat: nls.BundleFormat.standalone,
})();
const localize: nls.LocalizeFunc = nls.loadMessageBundle();

let statusBar: ui.UI = ui.getUI();

// Each different scenario of building the same makefile, in the same environment, represents a configuration.
// Example: "make BUILD_TYPE=Debug" and "make BUILD_TYPE=Release" can be the debug and release configurations.
// The user can save several different such configurations in makefile.configurations setting,
// from which one can be picked via this extension and saved in settings.

// Priority rules for where is the Makefile Tools extension parsing the needed information from:
//    1. makefile.configurations.buildLog setting
//    2. makefile.buildLog setting
//    3. makefile.configurations.makePath, makefile.configurations.makeArgs
//    4. makefile.makePath and default args
//    5. default make tool and args

export interface MakefileConfiguration {
  // A name associated with a particular build command process and args/options
  name: string;

  // The path (full or relative to the workspace folder) to the makefile
  makefilePath?: string;

  // make, nmake, specmake...
  // This is sent to spawnChildProcess as process name
  // It can have full path, relative path to the workspace folder or only tool name
  // Don't include args in makePath
  makePath?: string;

  // a folder path (full or relative) containing the entrypoint makefile
  makeDirectory?: string;

  // options used in the build invocation
  // don't use more than one argument in a string
  makeArgs?: string[];

  // list of problem matcher names to be used when building the current target
  problemMatchers?: string[];

  // a pre-generated build log, from which it is preffered to parse from,
  // instead of the dry-run output of the make tool
  buildLog?: string;

  // arguments for the pre configure script
  preConfigureArgs?: string[];

  // arguments for the post configure script
  postConfigureArgs?: string[];

  // TODO: investigate how flexible this is to integrate with other build systems than the MAKE family
  // (basically anything that can produce a dry-run output is sufficient)
  // Implement set-able dry-run, verbose, change-directory and always-make switches
  // since different tools may use different arguments for the same behavior
}

// Last configuration name picked from the set defined in makefile.configurations setting.
// Saved into the workspace state. Also reflected in the configuration status bar button.
// If no particular current configuration is defined in settings, set to 'Default'.
let currentMakefileConfiguration: string;
export function getCurrentMakefileConfiguration(): string {
  return currentMakefileConfiguration;
}
export async function setCurrentMakefileConfiguration(
  configuration: string
): Promise<void> {
  currentMakefileConfiguration = configuration;
  statusBar.setConfiguration(currentMakefileConfiguration);
  await analyzeConfigureParams();
}

// Read the current configuration from workspace state, update status bar item
export function readCurrentMakefileConfiguration(): void {
  let buildConfiguration: string | undefined =
    extension.getState().buildConfiguration;
  if (!buildConfiguration) {
    logger.message(
      localize(
        "no.current.configuration.defined.workspace.state",
        "No current configuration is defined in the workspace state. Assuming 'Default'."
      )
    );
    currentMakefileConfiguration = "Default";
  } else {
    logger.message(
      localize(
        "reading.current.configuration.workspace.state",
        'Reading current configuration "{0}" from the workspace state.',
        buildConfiguration
      )
    );
    currentMakefileConfiguration = buildConfiguration;
  }

  statusBar.setConfiguration(currentMakefileConfiguration);
}

// as described in makefile.panel.visibility
type MakefilePanelVisibility = {
  debug: boolean;
  run: boolean;
  buildCleanTarget: boolean;
};

// internal, runtime representation of an optional feature
type MakefilePanelVisibilityDescription = {
  propertyName: string;
  default: boolean;
  value: boolean;
  enablement?: string;
};

// To add an optional feature (one that can be enabled/disabled based
// on a property stored in settings.json):
// * define property under makefile.panel.visibility in package.json
// * initialize here the default values
// * if the feature controls the UI via enablement,
// *    make sure enablement is handled in package.json, you are done
// * if not, then add code to check Feature state wherever is needed.
class MakefilePanelVisibilityDescriptions {
  features: MakefilePanelVisibilityDescription[] = [
    {
      propertyName: "debug",
      enablement: "makefile:localDebugFeature",
      default: true,
      value: false,
    },
    {
      propertyName: "run",
      enablement: "makefile:localRunFeature",
      default: true,
      value: false,
    },
    {
      propertyName: "buildCleanTarget",
      enablement: "makefile:localBuildCleanTargetFeature",
      default: false,
      value: false,
    },
  ];
}

let panelVisibility: MakefilePanelVisibilityDescriptions =
  new MakefilePanelVisibilityDescriptions();

// Set all features to their defaults (enabled or disabled)
function initOptionalFeatures(): void {
  for (let feature of panelVisibility.features) {
    feature.value = feature.default;
  }
}
export function isOptionalFeatureEnabled(propertyName: string): boolean {
  for (let feature of panelVisibility.features) {
    if (feature.propertyName === propertyName) {
      return feature.value;
    }
  }
  return false;
}

// Override default settings for each feature based on workspace current information
async function updateOptionalFeaturesWithWorkspace(): Promise<void> {
  // optionalFeatures will be set with default values.
  // override with values from the workspace
  let features: MakefilePanelVisibility | undefined =
    (await util.getExpandedSetting<MakefilePanelVisibility>(
      "panel.visibility"
    )) || undefined;
  if (features) {
    if (Object.entries(features).length < panelVisibility.features.length) {
      // At least one feature is missing from the settings, which means we need to use defaults.
      // If we don't refresh defaults here, we won't cover the following scenario:
      //    - default TRUE feature
      //    - which was set to false in the settings, causing knownFeature.value to be false
      //    - just got removed from settings now, meaning it won't be included in the features varibale and the FOR won't loop through it
      //    giving it no opportunity to switch .value back to the default of TRUE.
      initOptionalFeatures();
    }
    for (let propEntry of Object.entries(features)) {
      for (let knownFeature of panelVisibility.features) {
        if (propEntry[0] === knownFeature.propertyName) {
          knownFeature.value = propEntry[1];
        }
      }
    }
  } else {
    initOptionalFeatures(); // no info in workspace, use defaults
  }
}

export function disableAllOptionallyVisibleCommands(): void {
  for (let feature of panelVisibility.features) {
    if (feature.enablement) {
      vscode.commands.executeCommand("setContext", feature.enablement, false);
    }
  }
}

function enableOptionallyVisibleCommands(): void {
  for (let feature of panelVisibility.features) {
    if (feature.enablement) {
      vscode.commands.executeCommand(
        "setContext",
        feature.enablement,
        feature.value
      );
    }
  }
}
async function readFeaturesVisibility(): Promise<void> {
  await updateOptionalFeaturesWithWorkspace();
}

let makePath: string | undefined;
export function getMakePath(): string | undefined {
  return makePath;
}
export function setMakePath(path: string): void {
  makePath = path;
}

// Read the path (full or directory only) of the make tool if defined in settings.
// It represents a default to look for if no other path is already included
// in "makefile.configurations.makePath".
async function readMakePath(): Promise<void> {
  makePath = await util.getExpandedSetting<string>("makePath");
  if (!makePath) {
    logger.message(
      localize(
        "no.make.tool.defined",
        "No path to the make tool is defined in the settings file."
      )
    );
  }
}

let makefilePath: string | undefined;
export function getMakefilePath(): string | undefined {
  return makefilePath;
}
export function setMakefilePath(path: string): void {
  makefilePath = path;
}
// Read the full path to the makefile if defined in settings.
// It represents a default to look for if no other makefile is already provided
// in makefile.configurations.makefilePath.
// TODO: validate and integrate with "-f [Makefile]" passed in makefile.configurations.makeArgs.
async function readMakefilePath(): Promise<void> {
  makefilePath = await util.getExpandedSetting<string>("makefilePath");
  if (!makefilePath) {
    logger.message(
      localize(
        "no.makefile.defined.in.settings",
        "No path to the makefile is defined in the settings file."
      )
    );
  } else {
    makefilePath = util.resolvePathToRoot(makefilePath);
  }
}

let makeDirectory: string | undefined;
export function getMakeDirectory(): string | undefined {
  return makeDirectory;
}
export function setMakeDirectory(dir: string): void {
  makeDirectory = dir;
}
// Read the make working directory path if defined in settings.
// It represents a default to look for if no other makeDirectory is already provided
// in makefile.configurations.makeDirectory.
// TODO: validate and integrate with "-C [DIR_PATH]" passed in makefile.configurations.makeArgs.
async function readMakeDirectory(): Promise<void> {
  makeDirectory = await util.getExpandedSetting<string>("makeDirectory");
  if (!makeDirectory) {
    logger.message(
      localize(
        "no.folder.path.defined.in.settings",
        "No folder path to the makefile is defined in the settings file."
      )
    );
  } else {
    makeDirectory = util.resolvePathToRoot(makeDirectory);
  }
}

// Command property accessible from launch.json:
// the folder in which the current "make" invocation operates:
// passed with -C (otherwise it is the workspace folder).
// Note: -f does not change the current working directory. It only points to a makefile somewhere else.
export function makeBaseDirectory(): string {
  // In case more than one -C arguments are given to "make", it will chose the last one.
  // getConfigurationMakeArgs will contain the final command we calculate for the "make" executable.
  // We don't need to know here which -C gets pushed last (global makeDirectory,
  // configuration local makeDirectory or one in makeArgs). Just reverse to easily get the last one.
  const makeArgs: string[] = getConfigurationMakeArgs().concat().reverse();
  let prevArg: string = "";
  for (const arg of makeArgs) {
    if (arg === "-C") {
      return prevArg;
    } else if (arg.startsWith("--directory")) {
      const eqIdx: number = arg.indexOf("=");
      return arg.substring(eqIdx + 1, arg.length);
    }

    // Since we reversed the "make" command line arguments, the path of a -C will be seen before the switch.
    // Remember every previous argument to have it available in case we find the first -C.
    prevArg = arg;
  }

  return util.getWorkspaceRoot();
}

let buildLog: string | undefined;
export function getBuildLog(): string | undefined {
  return buildLog;
}
export function setBuildLog(path: string): void {
  buildLog = path;
}

// Read from settings the path of the build log that is desired to be parsed
// instead of a dry-run command output.
// Useful for complex, tricky and corner case repos for which make --dry-run
// is not working as the extension expects.
// Example: --dry-run actually running configure commands, instead of only displaying them,
// possibly changing unexpectedly a previous configuration set by the repo developer.
// This scenario may also result in infinite loop, depending on how the makefile
// and the configuring process are written, thus making the extension unusable.
// Defining a build log to be parsed instead of a dry-run output represents a good alternative.
// Also useful for developing unit tests based on real world code,
// that would not clone a whole repo for testing.
// It is recommended to produce the build log with all the following commands,
// so that the extension has the best content to operate on.
//    --always-make (to make sure no target is skipped because it is up to date)
//    --keep-going (to not stumble on the first error)
//    --print-data-base (special verbose printing which this extension is using for parsing the makefile targets)
// If any of the above switches is missing, the extension may have less log to parse from,
// therefore offering less intellisense information for source files,
// identifying less possible binaries to debug or not providing any makefile targets (other than the 'all' default).
export async function readBuildLog(): Promise<boolean> {
  buildLog = await util.getExpandedSetting<string>("buildLog");
  if (buildLog) {
    buildLog = util.resolvePathToRoot(buildLog);
    logger.message(
      localize("build.log.defined.at", 'Build log defined at "{0}"', buildLog)
    );
    if (!util.checkFileExistsSync(buildLog)) {
      logger.message(
        localize("build.log.not.found.disk", "Build log not found on disk.")
      );
      return false;
    }
  }
  return true;
}

let loggingLevel: string | undefined;
export function getLoggingLevel(): string | undefined {
  return loggingLevel;
}
export function setLoggingLevel(logLevel: string): void {
  loggingLevel = logLevel;
}

// Read from settings the desired logging level for the Makefile Tools extension.
export async function readLoggingLevel(): Promise<void> {
  loggingLevel =
    (await util.getExpandedSetting<string>("loggingLevel")) || "Normal";
  logger.message(localize("logging.level", "Logging level: {0}", loggingLevel));
}

let extensionOutputFolder: string | undefined;
export function getExtensionOutputFolder(): string | undefined {
  return extensionOutputFolder;
}
export function setExtensionOutputFolder(folder: string): void {
  extensionOutputFolder = folder;
}

// Read from settings the path to a folder where the extension is dropping various output files
// (like extension.log, dry-run.log, targets.log).
// Useful to control where such potentially large files should reside.
export async function readExtensionOutputFolder(): Promise<void> {
  extensionOutputFolder = await util.getExpandedSetting<string>(
    "extensionOutputFolder"
  );
  if (extensionOutputFolder) {
    extensionOutputFolder = util.resolvePathToRoot(extensionOutputFolder);
  } else {
    extensionOutputFolder = extension.extensionContext.storagePath;
  }

  // Check one more time because the value can still be undefined if no folder was opened.
  if (extensionOutputFolder) {
    if (!util.checkDirectoryExistsSync(extensionOutputFolder)) {
      if (!util.createDirectorySync(extensionOutputFolder)) {
        extensionOutputFolder = extension.extensionContext.storagePath;
        logger.message(
          localize(
            "extension.output.folder.does.not.exist.no.creation",
            "Extension output folder does not exist and could not be created: {0}.",
            extensionOutputFolder
          )
        );
        logger.message(
          localize(
            "reverting.to.default.output.folder",
            "Reverting to '{0}' default for extension output folder.",
            extensionOutputFolder
          )
        );
        return;
      }
    }
    logger.message(
      localize(
        "dropping.various.extension.output.files",
        "Dropping various extension output files at {0}",
        extensionOutputFolder
      )
    );
  }
}

let extensionLog: string | undefined;
export function getExtensionLog(): string | undefined {
  return extensionLog;
}
export function setExtensionLog(path: string): void {
  extensionLog = path;
}

// Read from settings the path to a log file capturing all the "Makefile Tools" output channel content.
// Useful for very large repos, which would produce with a single command a log larger
// than the "Makefile Tools" output channel capacity.
// Also useful for developing unit tests based on real world code,
// that would not clone a whole repo for testing.
// If an extension log is specified, its content is cleared during activation.
// Any messages that are being logged throughout the lifetime of the extension
// are going to be appended to this file.
export async function readExtensionLog(): Promise<void> {
  extensionLog = await util.getExpandedSetting<string>("extensionLog");
  if (extensionLog) {
    // If there is a directory defined within the extension log path,
    // honor it and don't append to extensionOutputFolder.
    let parsePath: path.ParsedPath = path.parse(extensionLog);
    if (extensionOutputFolder && !parsePath.dir) {
      extensionLog = path.join(extensionOutputFolder, extensionLog);
    } else {
      extensionLog = util.resolvePathToRoot(extensionLog);
    }

    logger.message(
      localize(
        "writing.extension.log",
        "Writing extension log at {0}",
        extensionLog
      )
    );
  }
}

let preConfigureScript: string | undefined;
export function getPreConfigureScript(): string | undefined {
  return preConfigureScript;
}
export function setPreConfigureScript(path: string): void {
  preConfigureScript = path;
}

let preConfigureArgs: string[] = [];
export function getPreConfigureArgs(): string[] {
  return preConfigureArgs;
}
export function setPreConfigureArgs(args: string[]): void {
  preConfigureArgs = args;
}

let postConfigureScript: string | undefined;
export function getPostConfigureScript(): string | undefined {
  return postConfigureScript;
}
export function setPostConfigureScript(path: string): void {
  postConfigureScript = path;
}

let postConfigureArgs: string[] = [];
export function getPostConfigureArgs(): string[] {
  return postConfigureArgs;
}
export function setPostConfigureArgs(args: string[]): void {
  postConfigureArgs = args;
}

// Read from settings the path to a script file that needs to have been run at least once
// before a sucessful configure of this project.
export async function readPreConfigureScript(): Promise<void> {
  preConfigureScript = await util.getExpandedSetting<string>(
    "preConfigureScript"
  );
  if (preConfigureScript) {
    preConfigureScript = util.resolvePathToRoot(preConfigureScript);
    logger.message(
      localize(
        "found.preconfigure.script",
        "Found pre-configure script defined as {0}",
        preConfigureScript
      )
    );
    if (!util.checkFileExistsSync(preConfigureScript)) {
      logger.message(
        localize(
          "preconfigure.script.not.found.on.disk",
          "Pre-configure script not found on disk."
        )
      );
    }
  }
}

export async function readPreConfigureArgs(): Promise<void> {
  preConfigureArgs =
    (await util.getExpandedSetting<string[]>("preConfigureArgs")) ?? [];
  if (preConfigureArgs && preConfigureArgs.length > 0) {
    logger.message(
      localize(
        "preconfigure.arguments",
        "Pre-configure arguments: '{0}'",
        preConfigureArgs.join("', '")
      )
    );
  }
}

export async function readPostConfigureScript(): Promise<void> {
  postConfigureScript = await util.getExpandedSetting<string>(
    "postConfigureScript"
  );
  if (postConfigureScript) {
    postConfigureScript = util.resolvePathToRoot(postConfigureScript);
    logger.message(
      localize(
        "post.configure.script.defined.as",
        "Found post-configure script defined as {0}",
        postConfigureScript
      )
    );
    if (!util.checkFileExistsSync(postConfigureScript)) {
      logger.message(
        localize(
          "post.configure.not.found.on.disk",
          "Post-configure script not found on disk"
        )
      );
    }
  }
}

export async function readPostConfigureArgs(): Promise<void> {
  postConfigureArgs =
    (await util.getExpandedSetting<string[]>("postConfigureArgs")) ?? [];
  if (postConfigureArgs && postConfigureArgs.length > 0) {
    logger.message(
      localize(
        "post.configure.arguments.listed",
        "Post-configure arguments: '{0}'",
        postConfigureArgs.join("', '")
      )
    );
  }
}

let alwaysPreConfigure: boolean | undefined;
export function getAlwaysPreConfigure(): boolean | undefined {
  return alwaysPreConfigure;
}
export function setAlwaysPreConfigure(path: boolean): void {
  alwaysPreConfigure = path;
}

let alwaysPostConfigure: boolean | undefined;
export function getAlwaysPostConfigure(): boolean | undefined {
  return alwaysPostConfigure;
}
export function setAlwaysPostConfigure(path: boolean): void {
  alwaysPostConfigure = path;
}

// Read from settings whether the pre-configure step is supposed to be executed
// always before the configure operation.
export async function readAlwaysPreConfigure(): Promise<void> {
  alwaysPreConfigure = await util.getExpandedSetting<boolean>(
    "alwaysPreConfigure"
  );
  logger.message(
    localize(
      "always.pre.configure",
      "Always pre-configure: {0}",
      alwaysPreConfigure
    )
  );
}

export async function readAlwaysPostConfigure(): Promise<void> {
  alwaysPostConfigure = await util.getExpandedSetting<boolean>(
    "alwaysPostConfigure"
  );
  logger.message(
    localize(
      "always.post.configure",
      "Always post-configure: {0}",
      alwaysPostConfigure
    )
  );
}

let configurationCachePath: string | undefined;
export function getConfigurationCachePath(): string | undefined {
  return configurationCachePath;
}
export function setConfigurationCachePath(path: string): void {
  configurationCachePath = path;
}

// Read from settings the path to a cache file containing the output of the last dry-run make command.
// This file is recreated when opening a project, when changing the build configuration or the build target
// and when the settings watcher detects a change of any properties that may impact the dryrun output.
export async function readConfigurationCachePath(): Promise<void> {
  let oldConfigurationCachePath = configurationCachePath;
  configurationCachePath = await util.getExpandedSetting<string>(
    "configurationCachePath"
  );
  if (!configurationCachePath && extensionOutputFolder) {
    configurationCachePath = path.join(
      extensionOutputFolder,
      "configurationCache.log"
    );
  }

  if (configurationCachePath) {
    // If there is a directory defined within the configuration cache path,
    // honor it and don't append to extensionOutputFolder.
    let parsePath: path.ParsedPath = path.parse(configurationCachePath);
    if (extensionOutputFolder && !parsePath.dir) {
      configurationCachePath = path.join(
        extensionOutputFolder,
        configurationCachePath
      );
    } else {
      configurationCachePath = util.resolvePathToRoot(configurationCachePath);
    }

    if (oldConfigurationCachePath !== configurationCachePath) {
      logger.message(
        localize(
          "configurations.cached",
          "Configurations cached at {0}",
          configurationCachePath
        )
      );
    }
  }
}

let compileCommandsPath: string | undefined;
export function getCompileCommandsPath(): string | undefined {
  return compileCommandsPath;
}
export function setCompileCommandsPath(path: string): void {
  compileCommandsPath = path;
}
export async function readCompileCommandsPath(): Promise<void> {
  compileCommandsPath = await util.getExpandedSetting<string>(
    "compileCommandsPath"
  );
  if (compileCommandsPath) {
    compileCommandsPath = util.resolvePathToRoot(compileCommandsPath);
  }

  logger.message(
    localize(
      "compile.commands.json.path",
      "compile_commands.json path: {0}",
      compileCommandsPath
    )
  );
}

let additionalCompilerNames: string[] | undefined;
export function getAdditionalCompilerNames(): string[] | undefined {
  return additionalCompilerNames;
}
export function setAdditionalCompilerNames(compilerNames: string[]): void {
  additionalCompilerNames = compilerNames;
}
export async function readAdditionalCompilerNames(): Promise<void> {
  additionalCompilerNames = await util.getExpandedSetting<string[]>(
    "additionalCompilerNames"
  );
  if (additionalCompilerNames && additionalCompilerNames.length > 0) {
    logger.message(
      localize(
        "additional.compiler.names",
        "Additional compiler names: '{0}'",
        additionalCompilerNames?.join("', '")
      )
    );
  }
}

let excludeCompilerNames: string[] | undefined;
export function getExcludeCompilerNames(): string[] | undefined {
  return excludeCompilerNames;
}
export function setExcludeCompilerNames(compilerNames: string[]): void {
  excludeCompilerNames = compilerNames;
}
export async function readExcludeCompilerNames(): Promise<void> {
  excludeCompilerNames = await util.getExpandedSetting<string[]>(
    "excludeCompilerNames"
  );
  if (excludeCompilerNames && excludeCompilerNames.length > 0) {
    logger.message(
      localize(
        "exclude.compiler.names",
        "Exclude compiler names: '{0}'",
        excludeCompilerNames?.join("', '")
      )
    );
  }
}

let safeCommands: string[] | undefined;
export function getSafeCommands(): string[] | undefined {
  return safeCommands;
}
export function setSafeCommands(commands: string[]): void {
  safeCommands = commands;
}
export async function readSafeCommands(): Promise<void> {
  safeCommands = await util.getExpandedSetting<string[]>("safeCommands");
  if (safeCommands && safeCommands.length > 0) {
    logger.message(
      localize(
        "safe.commands",
        "Safe commands: '{0}'",
        safeCommands?.join("', '")
      ),
      "Debug"
    );
  }
}

let dryrunSwitches: string[] | undefined;
export function getDryrunSwitches(): string[] | undefined {
  return dryrunSwitches;
}
export function setDryrunSwitches(switches: string[]): void {
  dryrunSwitches = switches;
}

// Read from settings the dry-run switches array. If there is no user definition, the defaults are:
//   --always-make: to not skip over up-to-date targets
//   --keep-going: to not stop at the first error that is encountered
//   --print-data-base: to generate verbose log output that can be parsed to identify all the makefile targets
// Some code bases have various issues with the above make parameters: infrastructure (not build) errors,
// infinite reconfiguration loops, resulting in the extension being unusable.
// To work around this, the setting makefile.dryrunSwitches is providing a way to skip over the problematic make arguments,
// even if this results in not ideal behavior: less information available to be parsed, which leads to incomplete IntelliSense or missing targets.
export async function readDryrunSwitches(): Promise<void> {
  dryrunSwitches = await util.getExpandedSetting<string[]>("dryrunSwitches");
  if (dryrunSwitches && dryrunSwitches.length > 0) {
    logger.message(
      localize(
        "dry.run.switches",
        "Dry-run switches: '{0}'",
        dryrunSwitches?.join("', '")
      )
    );
  }
}

// Currently, the makefile extension supports debugging only an executable.
// TODO: Parse for symbol search paths
// TODO: support dll debugging.
export interface LaunchConfiguration {
  // The following properties constitute a minimal launch configuration object.
  // They all can be deduced from the dry-run output or build log.
  // When the user is selecting a launch configuration, the extension is verifying
  // whether there is an entry in the launch configurations array in settings
  // and if not, it is generating a new one with the values computed by the parser.
  binaryPath: string; // full path to the binary that this launch configuration is tied to
  binaryArgs: string[]; // arguments that this binary is called with for this launch configuration
  cwd: string; // folder from where the binary is run

  // The following represent optional properties that can be additionally defined by the user in settings.
  name?: string;
  description?: string;
  MIMode?: string;
  miDebuggerPath?: string;
  stopAtEntry?: boolean;
  symbolSearchPath?: string;
}

let launchConfigurations: LaunchConfiguration[] = [];
export function getLaunchConfigurations(): LaunchConfiguration[] {
  return launchConfigurations;
}
export function setLaunchConfigurations(
  configurations: LaunchConfiguration[]
): void {
  launchConfigurations = configurations;
}

// Read launch configurations defined by the user in settings: makefile.launchConfigurations[]
async function readLaunchConfigurations(): Promise<void> {
  launchConfigurations =
    (await util.getExpandedSetting<LaunchConfiguration[]>(
      "launchConfigurations"
    )) || [];
}

// Helper used to fill the launch configurations quick pick.
// The input object for this method is either read from the settings or it is an object
// constructed by the parser while analyzing the dry-run output (or the build log),
// when the extension is trying to determine if and how (from what folder, with what arguments)
// the makefile is invoking any of the programs that are built by the current target.
// Properties other than cwd, binary path and args could be manually defined by the user
// in settings (after the extension creates a first minimal launch configuration object) and are not relevant
// for the strings being used to populate the quick pick.
// Syntax:
//    [CWD path]>[binaryPath]([binaryArg1,binaryArg2,binaryArg3,...])
export function launchConfigurationToString(
  configuration: LaunchConfiguration
): string {
  let binPath: string = util.makeRelPath(
    configuration.binaryPath,
    configuration.cwd
  );
  let binArgs: string = configuration.binaryArgs.join(",");
  return `${configuration.cwd}>${binPath}(${binArgs})`;
}

// Helper returning the user-friendly display name for a launch configuration.
// Returns the user-defined "name" when available, otherwise falls back to
// the technical launchConfigurationToString representation.
export function launchConfigurationDisplayName(
  configuration: LaunchConfiguration
): string {
  return configuration.name || launchConfigurationToString(configuration);
}

// Helper used to construct a minimal launch configuration object
// (only cwd, binary path and arguments) from a string that respects
// the syntax of its quick pick.
export async function stringToLaunchConfiguration(
  str: string
): Promise<LaunchConfiguration | undefined> {
  let regexp: RegExp = /(.*)\>(.*)\((.*)\)/gm;
  let match: RegExpExecArray | null = regexp.exec(str);

  if (match) {
    let fullPath: string = await util.makeFullPath(match[2], match[1]);
    let splitArgs: string[] = match[3] === "" ? [] : match[3].split(",");

    return {
      cwd: match[1],
      binaryPath: fullPath,
      binaryArgs: splitArgs,
    };
  } else {
    return undefined;
  }
}

let currentLaunchConfiguration: LaunchConfiguration | undefined;
export function getCurrentLaunchConfiguration():
  | LaunchConfiguration
  | undefined {
  return currentLaunchConfiguration;
}
export async function setCurrentLaunchConfiguration(
  configuration: LaunchConfiguration | undefined
): Promise<void> {
  currentLaunchConfiguration = configuration;
  let launchConfigStr: string = currentLaunchConfiguration
    ? launchConfigurationDisplayName(currentLaunchConfiguration)
    : "";
  statusBar.setLaunchConfiguration(launchConfigStr);
  await extension._projectOutlineProvider.updateLaunchTarget(launchConfigStr);
}

function getLaunchConfiguration(name: string): LaunchConfiguration | undefined {
  return launchConfigurations.find((k) => {
    if (
      util.areLaunchConfigurationStringsEqual(
        launchConfigurationToString(k),
        name
      )
    ) {
      return { ...k, keep: true };
    }
  });
}

// Construct the current launch configuration object:
// Read the identifier from workspace state storage, then find the corresponding object
// in the launch configurations array from settings.
// Also update the status bar item.
async function readCurrentLaunchConfiguration(): Promise<void> {
  await readLaunchConfigurations();
  let currentLaunchConfigurationName: string | undefined =
    extension.getState().launchConfiguration;
  if (currentLaunchConfigurationName) {
    currentLaunchConfiguration = getLaunchConfiguration(
      currentLaunchConfigurationName
    );
  }

  let launchConfigStr: string = "";
  if (currentLaunchConfiguration) {
    launchConfigStr = launchConfigurationDisplayName(currentLaunchConfiguration);
    logger.message(
      localize(
        "reading.current.launch.configuration",
        'Reading current launch configuration "{0}" from the workspace state.',
        launchConfigStr
      )
    );
  } else {
    // A null launch configuration after a non empty launch configuration string name
    // means that the name stored in the project state does not match any of the entries in settings.
    // This typically happens after the user modifies manually "makefile.launchConfigurations"
    // in the .vscode/settings.json, specifically the entry that corresponds to the current launch configuration.
    // Make sure to unset the launch configuration in this scenario.
    if (
      currentLaunchConfigurationName !== undefined &&
      currentLaunchConfigurationName !== ""
    ) {
      logger.message(
        localize(
          "launch.configuration.no.longer.defined.settings",
          'Launch configuration "{0}" is no longer defined in settings "makefile.launchConfigurations".',
          currentLaunchConfigurationName
        )
      );
      await setLaunchConfigurationByName("");
    } else {
      logger.message(
        localize(
          "no.current.launch.configurations.in.state",
          "No current launch configuration is set in the workspace state."
        )
      );
    }
  }

  statusBar.setLaunchConfiguration(
    launchConfigStr || localize("no.launch.configuration.set", "No launch configuration set")
  );
  await extension._projectOutlineProvider.updateLaunchTarget(launchConfigStr);
}

export interface DefaultLaunchConfiguration {
  MIMode?: string;
  miDebuggerPath?: string;
  stopAtEntry?: boolean;
  symbolSearchPath?: string;
}

let defaultLaunchConfiguration: DefaultLaunchConfiguration | undefined;
export function getDefaultLaunchConfiguration():
  | DefaultLaunchConfiguration
  | undefined {
  return defaultLaunchConfiguration;
}
// No setter needed. Currently only the user can define makefile.defaultLaunchConfiguration

export async function readDefaultLaunchConfiguration(): Promise<void> {
  defaultLaunchConfiguration =
    await util.getExpandedSetting<DefaultLaunchConfiguration>(
      "defaultLaunchConfiguration"
    );
  logger.message(
    localize(
      "default.launch.configuration",
      "Default launch configuration: MIMode = {0},\n                miDebuggerPath = {1},\n                stopAtEntry = {2},\n                symbolSearchPath = {3}",
      defaultLaunchConfiguration?.MIMode,
      defaultLaunchConfiguration?.miDebuggerPath,
      defaultLaunchConfiguration?.stopAtEntry,
      defaultLaunchConfiguration?.symbolSearchPath
    )
  );
}

// Command name and args are used when building from within the VS Code Makefile Tools Extension,
// when parsing all the targets that exist and when updating the cpptools configuration provider
// for IntelliSense.
let configurationMakeCommand: string;
export function getConfigurationMakeCommand(): string {
  return configurationMakeCommand;
}
export function setConfigurationMakeCommand(name: string): void {
  configurationMakeCommand = name;
}

let configurationMakeArgs: string[] = [];
export function getConfigurationMakeArgs(): string[] {
  return configurationMakeArgs;
}
export function setConfigurationMakeArgs(args: string[]): void {
  configurationMakeArgs = args;
}

// The following (makefile, problem matchers, build log), same as command&args above
// are deduced via a set of rules of defaults and overrides that we calculate only when necessary
// and access the last result otherwise.
let configurationMakefile: string | undefined;
export function getConfigurationMakefile(): string | undefined {
  return configurationMakefile;
}
export function setConfigurationMakefile(
  makefilePath: string | undefined
): void {
  configurationMakefile = makefilePath;
}

let configurationProblemMatchers: string[] = [];
export function getConfigurationProblemMatchers(): string[] {
  return configurationProblemMatchers;
}
export function setConfigurationProblemMatchers(
  problemMatchers: string[]
): void {
  configurationProblemMatchers = problemMatchers;
}

let configurationBuildLog: string | undefined;
export function getConfigurationBuildLog(): string | undefined {
  return configurationBuildLog;
}
export function setConfigurationBuildLog(name: string): void {
  configurationBuildLog = name;
}

let configurationPreConfigureArgs: string[] = [];
export function getConfigurationPreConfigureArgs(): string[] {
  return configurationPreConfigureArgs;
}
export function setConfigurationPreConfigureArgs(args: string[]): void {
  configurationPreConfigureArgs = args;
}

let configurationPostConfigureArgs: string[] = [];
export function getConfigurationPostConfigureArgs(): string[] {
  return configurationPostConfigureArgs;
}
export function setConfigurationPostConfigureArgs(args: string[]): void {
  configurationPostConfigureArgs = args;
}

// Analyze the settings of the current makefile configuration and the global workspace settings,
// according to various merging rules and decide what make command and build log
// apply to the current makefile configuration.
async function analyzeConfigureParams(): Promise<void> {
  getBuildLogForConfiguration(currentMakefileConfiguration);
  await getCommandForConfiguration(currentMakefileConfiguration);
  getProblemMatchersForConfiguration(currentMakefileConfiguration);
  getPreConfigureArgsForConfiguration(currentMakefileConfiguration);
  getPostConfigureArgsForConfiguration(currentMakefileConfiguration);
}

export function getMakefileConfiguration(
  configuration: string | undefined
): MakefileConfiguration | undefined {
  return makefileConfigurations.find((k) => {
    if (k.name === configuration) {
      return k;
    }
  });
}

// Helper to find in the array of MakefileConfiguration which command/args correspond to a configuration name.
// Higher level settings (like makefile.makePath, makefile.makefilePath or makefile.makeDirectory)
// also have an additional effect on the final command.
export async function getCommandForConfiguration(
  configuration: string | undefined
): Promise<void> {
  let makefileConfiguration: MakefileConfiguration | undefined =
    getMakefileConfiguration(configuration);

  let makeParsedPathSettings: path.ParsedPath | undefined = makePath
    ? path.parse(makePath)
    : undefined;
  let makeParsedPathConfigurations: path.ParsedPath | undefined =
    makefileConfiguration?.makePath
      ? path.parse(makefileConfiguration?.makePath)
      : undefined;

  configurationMakeArgs = [];

  // Name of the make tool can be defined as makePath in makefile.configurations or as makefile.makePath.
  // When none defined, default to "make".
  configurationMakeCommand =
    makeParsedPathConfigurations?.base ||
    makeParsedPathSettings?.base ||
    "make";
  let configurationMakeCommandExtension: string | undefined =
    makeParsedPathConfigurations?.ext || makeParsedPathSettings?.ext;

  // Prepend the directory path, if defined in either makefile.configurations or makefile.makePath (first has priority).
  let configurationCommandPath: string =
    makeParsedPathConfigurations?.dir || makeParsedPathSettings?.dir || "";
  configurationMakeCommand = path.join(
    configurationCommandPath,
    configurationMakeCommand
  );

  // Add "make" when only a directory path was specified.
  if (util.checkDirectoryExistsSync(configurationMakeCommand)) {
    configurationMakeCommand = path.join(configurationMakeCommand, "make");
  }

  // Add the ".exe" extension on windows if no extension was specified, otherwise the file search APIs don't find it.
  if (
    process.platform === "win32" &&
    configurationMakeCommandExtension === ""
  ) {
    configurationMakeCommand += ".exe";
  }

  // Add the makefile path via the -f make switch.
  // makefile.configurations.makefilePath overwrites makefile.makefilePath.
  configurationMakefile = makefileConfiguration?.makefilePath
    ? util.resolvePathToRoot(makefileConfiguration?.makefilePath)
    : makefilePath;
  if (configurationMakefile) {
    // check if the makefile path is a directory. If so, try adding `Makefile` or `makefile`
    if (util.checkDirectoryExistsSync(configurationMakefile)) {
      let makeFileTest: string = path.join(configurationMakefile, "Makefile");
      if (!util.checkFileExistsSync(makeFileTest)) {
        makeFileTest = path.join(configurationMakefile, "makefile");
      }

      // if we found the makefile in the directory, set the `configurationMakefile` to the found file path.
      if (util.checkFileExistsSync(makeFileTest)) {
        configurationMakefile = makeFileTest;
      }
    }

    configurationMakeArgs.push("-f");
    configurationMakeArgs.push(`${configurationMakefile}`);
    // Need to rethink this (GitHub 59).
    // Some repos don't work when we automatically add -C, others don't work when we don't.
    // configurationMakeArgs.push("-C");
    // configurationMakeArgs.push(path.parse(configurationMakefile).dir);
  }

  // Add the working directory path via the -C switch.
  // makefile.configurations.makeDirectory overwrites makefile.makeDirectory.
  let makeDirectoryUsed: string | undefined =
    makefileConfiguration?.makeDirectory
      ? util.resolvePathToRoot(makefileConfiguration?.makeDirectory)
      : makeDirectory;
  if (makeDirectoryUsed) {
    configurationMakeArgs.push("-C");
    configurationMakeArgs.push(`${makeDirectoryUsed}`);
  }

  // Make sure we append "makefile.configurations[].makeArgs" last, in case the developer wants to overwrite any arguments that the extension
  // deduces from the settings. Additionally, for -f/-C, resolve path to root.
  if (makefileConfiguration?.makeArgs) {
    let prevArg: string = "";
    makefileConfiguration.makeArgs.forEach((arg) => {
      if (prevArg === "-C") {
        configurationMakeArgs.push(util.resolvePathToRoot(arg));
      } else if (arg.startsWith("--directory")) {
        const eqIdx: number = arg.indexOf("=");
        const folderStr: string = arg.substring(eqIdx + 1, arg.length);
        configurationMakeArgs.push(
          `--directory=${util.resolvePathToRoot(folderStr)}`
        );
      } else {
        configurationMakeArgs.push(arg);
      }

      prevArg = arg;
    });
  }

  if (configurationMakeCommand) {
    logger.message(
      localize(
        "deduced.command.configuration",
        "Deduced command '{0}' for configuration \"{1}\"",
        `${configurationMakeCommand} ${configurationMakeArgs.join(" ")}`,
        configuration
      )
    );
  }

  // Check for makefile path on disk: we search first for any makefile specified via the makefilePath setting,
  // then via the makeDirectory setting and then in the root of the workspace. On linux/mac, it often is 'Makefile', so verify that we default to the right filename.
  if (!configurationMakefile) {
    if (makeDirectoryUsed) {
      configurationMakefile = util.resolvePathToRoot(
        path.join(makeDirectoryUsed, "Makefile")
      );
      if (!util.checkFileExistsSync(configurationMakefile)) {
        configurationMakefile = util.resolvePathToRoot(
          path.join(makeDirectoryUsed, "makefile")
        );
      }
    } else {
      configurationMakefile = util.resolvePathToRoot("./Makefile");
      if (!util.checkFileExistsSync(configurationMakefile)) {
        configurationMakefile = util.resolvePathToRoot("./makefile");
      }
    }
  }

  // Validation and warnings about properly defining the makefile and make tool.
  // These are not needed if the current configuration reads from a build log instead of dry-run output.
  let buildLog: string | undefined = getConfigurationBuildLog();
  let buildLogContent: string | undefined = buildLog
    ? util.readFile(buildLog)
    : undefined;
  if (!buildLogContent) {
    if (
      (!makeParsedPathSettings || makeParsedPathSettings.name === "") &&
      (!makeParsedPathConfigurations ||
        makeParsedPathConfigurations.name === "")
    ) {
      logger.message(
        localize(
          "could.not.find.make.file.tools.name",
          "Could not find any make tool file name in makefile.configurations.makePath, nor in makefile.makePath. Assuming make."
        )
      );
    }

    // If configuration command has a path (absolute or relative), check if it exists on disk and error if not.
    // If no path is given to the make tool, search all paths in the environment and error if make is not on the path.
    if (configurationCommandPath !== "") {
      if (!util.checkFileExistsSync(configurationMakeCommand)) {
        logger.message(
          localize(
            "make.was.not.found.on.disk",
            "Make was not found on disk at the location provided via makefile.makePath or makefile.configurations[].makePath."
          )
        );

        // How often location settings don't work (maybe because not yet expanding variables)?
        const telemetryProperties: telemetry.Properties = {
          reason: "not found at path given in settings",
        };
        telemetry.logEvent("makeNotFound", telemetryProperties);
      }
    } else {
      const makeBaseName: string = path.parse(configurationMakeCommand).base;
      const makePathInEnv: string | undefined =
        util.toolPathInEnv(makeBaseName);
      if (!makePathInEnv) {
        logger.message(
          localize(
            "make.was.not.found.in.settings.not.environment",
            "Make was not given any path in settings and is also not found on the environment path."
          )
        );

        // Do the users need an environment automatically set by the extension?
        // With a kits feature or expanding on the pre-configure script.
        const telemetryProperties: telemetry.Properties = {
          reason: "not found in environment path",
        };
        telemetry.logEvent("makeNotFound", telemetryProperties);
      }
    }

    if (!util.checkFileExistsSync(configurationMakefile)) {
      logger.message(
        localize(
          "makefile.entry.point.not.found",
          "The makefile entry point was not found. Make sure it exists at the location defined by makefile.makefilePath, makefile.configurations[].makefilePath, makefile makefile.makeDirectory, makefile.configurations[].makeDirectory or in the root of the workspace."
        )
      );

      // we may need more advanced ability to process settings
      // insight into different project structures
      const telemetryProperties: telemetry.Properties = {
        reason:
          makefileConfiguration?.makefilePath || makefilePath
            ? "not found at path given in settings"
            : makeDirectoryUsed
            ? "not found in -C provided make directory"
            : "not found in workspace root",
      };

      telemetry.logEvent("makefileNotFound", telemetryProperties);
      await extension.setFullFeatureSet(false);
      disableAllOptionallyVisibleCommands();
    } else {
      if (vscode.workspace.isTrusted) {
        // full feature set ON only for trusted workspaces
        await extension.setFullFeatureSet(true);
        enableOptionallyVisibleCommands();
      }
    }
  } else {
    // If we have a build log, then we want Makefile Tools to be fully active and the UI visible,
    // unless the workspace is untrusted.
    if (vscode.workspace.isTrusted) {
      await extension.setFullFeatureSet(true);
      enableOptionallyVisibleCommands();
    }
  }
}

// Helper to find in the array of MakefileConfiguration which problemMatchers correspond to a configuration name
export function getProblemMatchersForConfiguration(
  configuration: string | undefined
): void {
  let makefileConfiguration: MakefileConfiguration | undefined =
    getMakefileConfiguration(configuration);

  configurationProblemMatchers = makefileConfiguration?.problemMatchers || [];
}

// Helper to find in the array of MakefileConfiguration which buildLog correspond to a configuration name
export function getBuildLogForConfiguration(
  configuration: string | undefined
): void {
  let makefileConfiguration: MakefileConfiguration | undefined =
    getMakefileConfiguration(configuration);

  configurationBuildLog = makefileConfiguration?.buildLog;

  if (configurationBuildLog) {
    logger.message(
      localize(
        "found.build.log.path.in.setting",
        'Found build log path setting "{0}" defined for configuration "{1}"',
        configurationBuildLog,
        configuration
      )
    );

    if (!path.isAbsolute(configurationBuildLog)) {
      configurationBuildLog = path.join(
        util.getWorkspaceRoot(),
        configurationBuildLog
      );
      logger.message(
        localize(
          "resolving.build.log.path.to",
          'Resolving build log path to "{0}"',
          configurationBuildLog
        )
      );
    }

    if (!util.checkFileExistsSync(configurationBuildLog)) {
      logger.message(
        localize(
          "build.log.not.found.remove.setting",
          "Build log not found. Remove the build log setting or provide a build log file on disk at the given location."
        )
      );
    }
  } else {
    // Default to an eventual build log defined in settings
    // If that one is not found on disk, the setting reader already warned about it.
    configurationBuildLog = buildLog;
  }
}

export function getPreConfigureArgsForConfiguration(
  configuration: string | undefined
): void {
  let makefileConfiguration: MakefileConfiguration | undefined =
    getMakefileConfiguration(configuration);
  const localPreConfigArgs = makefileConfiguration?.preConfigureArgs;

  if (localPreConfigArgs) {
    configurationPreConfigureArgs = localPreConfigArgs;
  } else {
    configurationPreConfigureArgs = preConfigureArgs;
  }
}

export function getPostConfigureArgsForConfiguration(
  configuration: string | undefined
): void {
  let makefileConfiguration: MakefileConfiguration | undefined =
    getMakefileConfiguration(configuration);
  const localPostConfigArgs = makefileConfiguration?.postConfigureArgs;

  if (localPostConfigArgs) {
    configurationPostConfigureArgs = localPostConfigArgs;
  } else {
    configurationPostConfigureArgs = postConfigureArgs;
  }
}

let makefileConfigurations: MakefileConfiguration[] = [];
export function getMakefileConfigurations(): MakefileConfiguration[] {
  return makefileConfigurations;
}
export function setMakefileConfigurations(
  configurations: MakefileConfiguration[]
): void {
  makefileConfigurations = configurations;
}

// Read make configurations optionally defined by the user in settings: makefile.configurations.
export async function readMakefileConfigurations(): Promise<void> {
  // We need to read "makefile.configurations" unexpanded first, because we may write back into these settings
  // in case we indentify "name" missing. We'll expand later, see end of function.
  let workspaceConfiguration: vscode.WorkspaceConfiguration =
    vscode.workspace.getConfiguration("makefile");
  makefileConfigurations =
    workspaceConfiguration.get<MakefileConfiguration[]>("configurations") || [];
  let detectedUnnamedConfigurations: boolean = false;
  let unnamedConfigurationId: number = 0;

  // Collect unnamed configurations (probably) defined by the extension earlier,
  // to make sure we avoid duplicates in case any new configuration is in need of a name.
  let unnamedConfigurationNames: string[] = makefileConfigurations.map((k) => {
    return k.name;
  });
  unnamedConfigurationNames = unnamedConfigurationNames.filter(
    (item) => item && item.startsWith("Unnamed configuration")
  );

  makefileConfigurations.forEach((element) => {
    if (!element.name) {
      detectedUnnamedConfigurations = true;

      // Just considering the possibility that there are already unnamed configurations
      // defined with IDs other than the rule we assume (like not consecutive numbers, but not only).
      // This may happen when the user deletes configurations at some point without updating the IDs.
      unnamedConfigurationId++;
      let autoGeneratedName: string = `Unnamed configuration ${unnamedConfigurationId}`;
      while (unnamedConfigurationNames.includes(autoGeneratedName)) {
        unnamedConfigurationId++;
        autoGeneratedName = `Unnamed configuration ${unnamedConfigurationId}`;
      }

      element.name = autoGeneratedName;
      logger.message(
        localize(
          "defining.name.for.unnamed",
          "Defining name {0} for unnamed configuration {1}.",
          autoGeneratedName,
          element.name
        )
      );
    }
  });

  if (detectedUnnamedConfigurations) {
    logger.message(
      localize(
        "updating.makefile.configurations.settings",
        "Updating makefile configurations in settings."
      )
    );
    await workspaceConfiguration.update(
      "configurations",
      makefileConfigurations
    );
  }

  // Now read "makefile.configurations" again and expand as needed.
  makefileConfigurations =
    (await util.getExpandedSetting<MakefileConfiguration[]>(
      "configurations"
    )) || [];

  // Log the updated list of configuration names
  const makefileConfigurationNames: string[] = makefileConfigurations.map(
    (k) => {
      return k.name;
    }
  );

  // The configuration picker must stay reachable when named configurations exist, even if the
  // implicit "Default" one has no makefile (which turns off makefile:fullFeatureSet).
  await vscode.commands.executeCommand(
    "setContext",
    "makefile:hasConfigurations",
    makefileConfigurationNames.length > 0
  );

  if (makefileConfigurationNames.length > 0) {
    logger.message(
      localize(
        "found.following.configurations.defined.setting",
        "Found the following configurations defined in makefile.configurations setting: {0}",
        makefileConfigurationNames.join(";")
      )
    );
  }

  // Verify if the current makefile configuration (check against the expanded values)
  // is still part of the list and unset otherwise.
  // Exception: "Default" which means the user didn't set it and relies on whatever default
  // the current set of makefiles support. "Default" is not going to be part of the list
  // but we shouldn't log about it.
  if (
    currentMakefileConfiguration !== "Default" &&
    !makefileConfigurationNames.includes(currentMakefileConfiguration)
  ) {
    logger.message(
      localize(
        "current.makefile.configuration.not.present",
        "Current makefile configuration ${currentMakefileConfiguration} is no longer present in the available list. Re-setting the current makefile configuration to default.",
        currentMakefileConfiguration
      )
    );
    await setConfigurationByName("Default");
  }
}

// Last target picked from the set of targets that are run by the makefiles
// when building for the current configuration.
// Saved into the settings storage. Also reflected in the configuration status bar button
let currentTarget: string | undefined;
export function getCurrentTarget(): string | undefined {
  return currentTarget;
}
export function setCurrentTarget(target: string | undefined): void {
  currentTarget = target;
}

// Read current target from workspace state, update status bar item
function readCurrentTarget(): void {
  let buildTarget: string | undefined = extension.getState().buildTarget;
  if (!buildTarget) {
    logger.message(
      localize(
        "no.target.defined.assuming.default",
        "No target defined in the workspace state. Assuming 'Default'."
      )
    );
    statusBar.setTarget("Default");
    // If no particular target is defined in settings, use 'Default' for the button
    // but keep the variable empty, to not append it to the make command.
    currentTarget = "";
  } else {
    currentTarget = buildTarget;
    logger.message(
      localize(
        "reading.current.build.target.from.state",
        'Reading current build target "{0}" from the workspace state.',
        currentTarget
      )
    );
    statusBar.setTarget(currentTarget);
  }
}

let configureOnOpen: boolean | undefined;
export function getConfigureOnOpen(): boolean | undefined {
  return configureOnOpen;
}
export function setConfigureOnOpen(configure: boolean): void {
  configureOnOpen = configure;
}
export async function readConfigureOnOpen(): Promise<void> {
  configureOnOpen = await util.getExpandedSetting<boolean>("configureOnOpen");
  logger.message(
    localize("configuring.on.open", "Configure on open: {0}", configureOnOpen)
  );
}

let configureOnEdit: boolean | undefined;
export function getConfigureOnEdit(): boolean | undefined {
  return configureOnEdit;
}
export function setConfigureOnEdit(configure: boolean): void {
  configureOnEdit = configure;
}
export async function readConfigureOnEdit(): Promise<void> {
  configureOnEdit = await util.getExpandedSetting<boolean>("configureOnEdit");
  logger.message(
    localize("configure.on.edit", "Configure on edit: {0}", configureOnEdit)
  );
}

let configureAfterCommand: boolean | undefined;
export function getConfigureAfterCommand(): boolean | undefined {
  return configureAfterCommand;
}
export function setConfigureAfterCommand(configure: boolean): void {
  configureAfterCommand = configure;
}
export async function readConfigureAfterCommand(): Promise<void> {
  configureAfterCommand = await util.getExpandedSetting<boolean>(
    "configureAfterCommand"
  );
  logger.message(
    localize(
      "configure.after.command",
      "Configure after command: {0}",
      configureAfterCommand
    )
  );
}

let cleanConfigureOnConfigurationChange: boolean | undefined;
export function getCleanConfigureOnConfigurationChange(): boolean | undefined {
  return cleanConfigureOnConfigurationChange;
}
export function setCleanConfigureOnConfigurationChange(clean: boolean): void {
  cleanConfigureOnConfigurationChange = clean;
}
export async function readCleanConfigureOnConfigurationChange(): Promise<void> {
  cleanConfigureOnConfigurationChange = await util.getExpandedSetting<boolean>(
    "cleanConfigureOnConfigurationChange"
  );
  logger.message(
    localize(
      "clean.configure.on.configuration.change",
      "Clean configure on configuration change: {0}",
      cleanConfigureOnConfigurationChange
    )
  );
}

let phonyOnlyTargets: boolean | undefined;
export function getPhonyOnlyTargets(): boolean | undefined {
  return phonyOnlyTargets;
}
export function setPhonyOnlyTargets(phony: boolean): void {
  phonyOnlyTargets = phony;
}
export async function readPhonyOnlyTargets(): Promise<void> {
  phonyOnlyTargets = await util.getExpandedSetting<boolean>("phonyOnlyTargets");
  logger.message(
    localize("only.phony.targets", "Only .PHONY targets: {0}", phonyOnlyTargets)
  );
}

let saveBeforeBuildOrConfigure: boolean | undefined;
export function getSaveBeforeBuildOrConfigure(): boolean | undefined {
  return saveBeforeBuildOrConfigure;
}
export function setSaveBeforeBuildOrConfigure(save: boolean): void {
  saveBeforeBuildOrConfigure = save;
}
export async function readSaveBeforeBuildOrConfigure(): Promise<void> {
  saveBeforeBuildOrConfigure = await util.getExpandedSetting<boolean>(
    "saveBeforeBuildOrConfigure"
  );
  logger.message(
    localize(
      "save.before.build.or.configure",
      "Save before build or configure: {0}",
      saveBeforeBuildOrConfigure
    )
  );
}

let buildBeforeLaunch: boolean | undefined;
export function getBuildBeforeLaunch(): boolean | undefined {
  return buildBeforeLaunch;
}
export function setBuildBeforeLaunch(build: boolean): void {
  buildBeforeLaunch = build;
}
export async function readBuildBeforeLaunch(): Promise<void> {
  buildBeforeLaunch = await util.getExpandedSetting<boolean>(
    "buildBeforeLaunch"
  );
  logger.message(
    localize(
      "build.before.launch",
      "Build before launch: {0}",
      buildBeforeLaunch
    )
  );
}

let buildOnSave: boolean | undefined;
export function getBuildOnSave(): boolean | undefined {
  return buildOnSave;
}
export function setBuildOnSave(build: boolean): void {
  buildOnSave = build;
}
export async function readBuildOnSave(): Promise<void> {
  buildOnSave = await util.getExpandedSetting<boolean>("buildOnSave");
  logger.message(
    localize("build.on.save", "Build on save: {0}", buildOnSave)
  );
}

let runOnSave: boolean | undefined;
export function getRunOnSave(): boolean | undefined {
  return runOnSave;
}
export function setRunOnSave(run: boolean): void {
  runOnSave = run;
}
export async function readRunOnSave(): Promise<void> {
  runOnSave = await util.getExpandedSetting<boolean>("runOnSave");
  logger.message(
    localize("run.on.save", "Run on save: {0}", runOnSave)
  );
}

let clearOutputBeforeBuild: boolean | undefined;
export function getClearOutputBeforeBuild(): boolean | undefined {
  return clearOutputBeforeBuild;
}
export function setClearOutputBeforeBuild(clear: boolean): void {
  clearOutputBeforeBuild = clear;
}
export async function readClearOutputBeforeBuild(): Promise<void> {
  clearOutputBeforeBuild = await util.getExpandedSetting<boolean>(
    "clearOutputBeforeBuild"
  );
  logger.message(
    localize(
      "clear.output.before.build",
      "Clear output before build: {0}",
      clearOutputBeforeBuild
    )
  );
}

// This setting is useful for some repos where directory changing commands (cd, push, pop)
// are missing or printed more than once, resulting in associating some IntelliSense information
// with the wrong file or even with a non existent URL.
// When this is set, the current path deduction relies only on --print-directory
// (which prints the messages regarding "Entering direcory" and "Leaving directory"),
// which is not perfect either for all repos.
let ignoreDirectoryCommands: boolean | undefined;
export function getIgnoreDirectoryCommands(): boolean | undefined {
  return ignoreDirectoryCommands;
}
export function setIgnoreDirectoryCommands(ignore: boolean): void {
  ignoreDirectoryCommands = ignore;
}
export async function readIgnoreDirectoryCommands(): Promise<void> {
  ignoreDirectoryCommands = await util.getExpandedSetting<boolean>(
    "ignoreDirectoryCommands"
  );
  logger.message(
    localize(
      "ignore.directory.commands",
      "Ignore directory commands: {0}",
      ignoreDirectoryCommands
    )
  );
}

// Initialization from the state of the workspace.
// The user does not have direct access to this data.
// The extension sets state variables via user actions like:
// set configuration, set build target, set launch target.
// At activation time we read from state, update UI accordingly
// and commands become available to be run in settings via expansion.
// These can also be resetted via the makefile.resetState command.
export function initFromState(): void {
  readCurrentMakefileConfiguration();
  readCurrentTarget();
}

// Initialization from settings (or backup default rules).
// This is called at activation time (with activation boolean being passed as true explicitly)
// or after any change in the configuration/build-target workspace state variables, in which case
// we need a refresh of all settings expanding ${configuration} or ${buildTarget}.
export async function initFromSettings(
  activation: boolean = false
): Promise<void> {
  // Read first anything related to the output folder and the extension log,
  // to be able to document any upcoming reads.
  await readExtensionOutputFolder();
  await readExtensionLog();

  // Delete the extension log file, if exists, even if we lose what we logged earlier
  // about reading the output folder and extension log.
  // The deletion should happen only at activation time (to not allow the log file to grow indefinitely),
  // while reading the settings is done at activation time  and also anytime later,
  // after changing a makefile configuration, a build or a launch target.
  let extensionLog: string | undefined = getExtensionLog();
  if (extensionLog && activation && util.checkFileExistsSync(extensionLog)) {
    util.deleteFileSync(extensionLog);
  }

  await readLoggingLevel();
  await readConfigurationCachePath();
  await readMakePath();
  await readMakefilePath();
  await readMakeDirectory();
  extension.updateBuildLogPresent(await readBuildLog());
  await readPreConfigureScript();
  await readPreConfigureArgs();
  await readAlwaysPreConfigure();
  await readPostConfigureScript();
  await readPostConfigureArgs();
  await readAlwaysPostConfigure();
  await readDryrunSwitches();
  await readAdditionalCompilerNames();
  await readExcludeCompilerNames();
  await readSafeCommands();
  await readMakefileConfigurations();
  await readCurrentLaunchConfiguration();
  await readDefaultLaunchConfiguration();
  await readConfigureOnOpen();
  await readConfigureOnEdit();
  await readConfigureAfterCommand();
  await readCleanConfigureOnConfigurationChange();
  await readPhonyOnlyTargets();
  await readSaveBeforeBuildOrConfigure();
  await readBuildBeforeLaunch();
  await readBuildOnSave();
  await readRunOnSave();
  await readClearOutputBeforeBuild();
  await readIgnoreDirectoryCommands();
  await readCompileCommandsPath();

  initOptionalFeatures();
  await readFeaturesVisibility();

  await analyzeConfigureParams();

  await extension._projectOutlineProvider.update(
    extension.getState().buildConfiguration,
    extension.getState().buildTarget,
    currentLaunchConfiguration
      ? launchConfigurationDisplayName(currentLaunchConfiguration)
      : undefined,
    getConfigurationMakefile(),
    getConfigurationMakeCommand(),
    getConfigurationBuildLog()
  );

  // Listen to the workspace trust change event
  vscode.workspace.onDidGrantWorkspaceTrust(async (e) => {
    await getCommandForConfiguration(currentMakefileConfiguration); // this refreshes fullFeatureSet and enables visible features
  });

  // Verify the dirty state of the IntelliSense config provider and update accordingly.
  // The makefile.configureOnEdit setting can be set to false when this behavior is inconvenient.
  vscode.window.onDidChangeActiveTextEditor(async (e) => {
    let language: string = "";
    if (e) {
      language = e.document.languageId;
    }

    // It is too annoying to generate a configure on any kind of editor focus change
    // (for example even searching in the logging window generates this event).
    // Since all the operations are guarded by the configureDirty state,
    // the only "operation" left that we need to make sure it's up to date
    // is IntelliSense, so trigger a configure when we switch editor focus
    // into C/C++ source code.
    switch (language) {
      case "c":
      case "cpp":
        // If configureDirty is already set from a previous VSCode session,
        // at workspace load this event (onDidChangeActiveTextEditor) is triggered automatically
        // and if makefile.configureOnOpen is true, there is a race between two configure operations,
        // one of which being unnecessary. If configureOnOpen is false, there is no race
        // but still we don't want to override the behavior desired by the user.
        // Additionally, if anything dirtied the configure state during a (pre)configure or build,
        // skip this clean configure, to avoid annoying "blocked operation" notifications.
        // The configure state remains dirty and a new configure will be triggered eventually:
        // (selecting a new configuration, target or launch, build, editor focus change).
        // Guarding only for not being blocked is not enough. For example,
        // in the first scenario explained above, the race happens when nothing looks blocked
        // here, but leading to a block notification soon.
        if (extension.getState().configureDirty && configureOnEdit) {
          if (
            extension.getCompletedConfigureInSession() &&
            !make.blockedByOp(make.Operations.configure, false)
          ) {
            logger.message(
              localize(
                "configurating.after.settings.or.makefile.changes",
                "Configuring after settings or makefile changes..."
              )
            );
            await make.configure(
              make.TriggeredBy.configureAfterEditorFocusChange
            ); // this sets configureDirty back to false if it succeeds
          }
        }

        break;

      default:
        break;
    }
  });

  // Modifying any makefile should trigger an IntelliSense config provider update,
  // so make the dirty state true.
  // TODO: limit to makefiles relevant to this project, instead of any random makefile anywhere.
  //       We can't listen only to the makefile pointed to by makefile.makefilePath or makefile.makeDirectory,
  //       because that is only the entry point and can refer to other relevant makefiles.
  // TODO: don't trigger an update for any dummy save, verify how the content changed.
  vscode.workspace.onDidSaveTextDocument(async (e) => {
    if (e.uri.fsPath.toLowerCase().endsWith("makefile")) {
      extension.getState().configureDirty = true;
    }

    // If buildOnSave or runOnSave is enabled, trigger a build when any file in the workspace is saved.
    // runOnSave will additionally run the target after a successful build.
    // This is useful for TDD workflows where tests are run automatically on save.
    if ((buildOnSave || runOnSave) && extension.getFullFeatureSet()) {
      // Avoid building when already building, configuring, or pre/post configuring.
      if (!make.blockedByOp(make.Operations.build, false)) {
        // If the project needs to configure first and configureAfterCommand is disabled,
        // we need to configure explicitly. If configureAfterCommand is enabled,
        // buildTarget will handle the configure automatically.
        if (extension.getState().configureDirty && !getConfigureAfterCommand()) {
          logger.message(
            localize("configuring.before.build.on.save", "Configuring before build on save...")
          );
          const configureResult = await make.configure(make.TriggeredBy.configureBeforeBuild);
          if (configureResult !== make.ConfigureBuildReturnCodeTypes.success) {
            logger.message(
              localize("configure.failed.skipping.build", "Configure failed, skipping build on save.")
            );
            return;
          }
        }
        logger.message(
          runOnSave
            ? localize("building.and.running.on.save", "Building and running on save...")
            : localize("building.on.save", "Building on save...")
        );
        const buildResult = await make.buildTarget(
          runOnSave ? make.TriggeredBy.runOnSave : make.TriggeredBy.buildOnSave,
          getCurrentTarget() || "",
          false
        );

        // If runOnSave is enabled and build succeeded, run the target.
        if (runOnSave && buildResult === make.ConfigureBuildReturnCodeTypes.success) {
          logger.message(
            localize("running.on.save", "Running on save...")
          );
          await launch.getLauncher().runCurrentTarget();
        }
      }
    }
  });

  // Watch for Makefile Tools setting updates that can change the IntelliSense config provider dirty state.
  // More than one setting may be updated on one settings.json save,
  // so make sure to OR the dirty state when it's calculated by a formula (not a simple TRUE value).
  vscode.workspace.onDidChangeConfiguration(async (e) => {
    if (
      vscode.workspace.workspaceFolders &&
      e.affectsConfiguration("makefile")
    ) {
      // We are interested in updating only some relevant properties.
      // A subset of these should also trigger an IntelliSense config provider update.
      // Avoid unnecessary updates (for example, when settings are modified via the extension quickPick).
      let telemetryProperties: telemetry.Properties | null = {};
      let updatedSettingsSubkeys: string[] = [];
      const keyRoot: string = "makefile";
      let subKey: string = "launchConfigurations";

      let updatedLaunchConfigurations: LaunchConfiguration[] | undefined =
        await util.getExpandedSetting<LaunchConfiguration[]>(subKey);
      if (!util.areEqual(updatedLaunchConfigurations, launchConfigurations)) {
        // Changing a launch configuration does not impact the make or compiler tools invocations,
        // so no IntelliSense update is needed.
        await readCurrentLaunchConfiguration(); // this gets a refreshed view of all launch configurations
        // and also updates the current one in case it was affected
        updatedSettingsSubkeys.push(subKey);
      }

      subKey = "defaultLaunchConfiguration";
      let updatedDefaultLaunchConfiguration:
        | DefaultLaunchConfiguration
        | undefined = await util.getExpandedSetting<DefaultLaunchConfiguration>(
        subKey
      );
      if (
        !util.areEqual(
          updatedDefaultLaunchConfiguration,
          defaultLaunchConfiguration
        )
      ) {
        // Changing a global debug configuration does not impact the make or compiler tools invocations,
        // so no IntelliSense update is needed.
        await readDefaultLaunchConfiguration();
        updatedSettingsSubkeys.push(subKey);
      }

      subKey = "loggingLevel";
      let updatedLoggingLevel: string | undefined =
        await util.getExpandedSetting<string>(subKey);
      if (updatedLoggingLevel !== loggingLevel) {
        await readLoggingLevel();
        updatedSettingsSubkeys.push(subKey);
      }

      subKey = "buildLog";
      let updatedBuildLog: string | undefined =
        await util.getExpandedSetting<string>(subKey);
      if (updatedBuildLog) {
        updatedBuildLog = util.resolvePathToRoot(updatedBuildLog);
      }
      if (updatedBuildLog !== buildLog) {
        // Configure is dirty only if the current configuration
        // doesn't have already another build log set
        // (which overrides the global one).
        let currentMakefileConfiguration: MakefileConfiguration | undefined =
          makefileConfigurations.find((k) => {
            if (k.name === getCurrentMakefileConfiguration()) {
              return k;
            }
          });

        extension.getState().configureDirty =
          extension.getState().configureDirty ||
          !currentMakefileConfiguration ||
          !currentMakefileConfiguration.buildLog;
        extension.updateBuildLogPresent(await readBuildLog());
        updatedSettingsSubkeys.push(subKey);
      }

      subKey = "extensionOutputFolder";
      let updatedExtensionOutputFolder: string | undefined =
        await util.getExpandedSetting<string>(subKey);
      if (updatedExtensionOutputFolder) {
        updatedExtensionOutputFolder = util.resolvePathToRoot(
          updatedExtensionOutputFolder
        );
        if (
          !util.checkDirectoryExistsSync(updatedExtensionOutputFolder) &&
          !util.createDirectorySync(updatedExtensionOutputFolder)
        ) {
          // No logging necessary about not being able to create the directory,
          // readExtensionOutputFolder called below will complain if it's the case.
          updatedExtensionOutputFolder = undefined;
        }
      }
      if (updatedExtensionOutputFolder !== extensionOutputFolder) {
        // No IntelliSense update needed.
        await readExtensionOutputFolder();
        updatedSettingsSubkeys.push(subKey);
      }

      subKey = "extensionLog";
      let updatedExtensionLog: string | undefined =
        await util.getExpandedSetting<string>(subKey);
      if (updatedExtensionLog) {
        // If there is a directory defined within the extension log path,
        // honor it and don't append to extensionOutputFolder.
        let parsePath: path.ParsedPath = path.parse(updatedExtensionLog);
        if (extensionOutputFolder && !parsePath.dir) {
          updatedExtensionLog = path.join(
            extensionOutputFolder,
            updatedExtensionLog
          );
        } else {
          updatedExtensionLog = util.resolvePathToRoot(updatedExtensionLog);
        }
      }
      if (updatedExtensionLog !== extensionLog) {
        // No IntelliSense update needed.
        await readExtensionLog();
        updatedSettingsSubkeys.push(subKey);
      }

      subKey = "preConfigureScript";
      let updatedPreConfigureScript: string | undefined =
        await util.getExpandedSetting<string>(subKey);
      if (updatedPreConfigureScript) {
        updatedPreConfigureScript = util.resolvePathToRoot(
          updatedPreConfigureScript
        );
      }
      if (updatedPreConfigureScript !== preConfigureScript) {
        // No IntelliSense update needed.
        await readPreConfigureScript();
        updatedSettingsSubkeys.push(subKey);
      }

      subKey = "preConfigureArgs";
      let updatedPreConfigureArgs: string[] | undefined =
        await util.getExpandedSetting<string[]>(subKey);
      if (
        updatedPreConfigureArgs &&
        !util.areEqual(updatedPreConfigureArgs, preConfigureArgs)
      ) {
        await readPreConfigureArgs();
        updatedSettingsSubkeys.push(subKey);
      }

      subKey = "postConfigureScript";
      let updatedPostConfigureScript: string | undefined =
        await util.getExpandedSetting<string>(subKey);
      if (updatedPostConfigureScript) {
        updatedPostConfigureScript = util.resolvePathToRoot(
          updatedPostConfigureScript
        );
      }
      if (updatedPostConfigureScript !== postConfigureScript) {
        await readPostConfigureScript();
        updatedSettingsSubkeys.push(subKey);
      }

      subKey = "postConfigureArgs";
      let updatedPostConfigureArgs: string[] | undefined =
        await util.getExpandedSetting<string[]>(subKey);
      if (
        updatedPostConfigureArgs &&
        !util.areEqual(updatedPostConfigureArgs, postConfigureArgs)
      ) {
        await readPostConfigureArgs();
        updatedSettingsSubkeys.push(subKey);
      }

      subKey = "alwaysPreConfigure";
      let updatedAlwaysPreConfigure: boolean | undefined =
        await util.getExpandedSetting<boolean>(subKey);
      if (updatedAlwaysPreConfigure !== alwaysPreConfigure) {
        // No IntelliSense update needed.
        await readAlwaysPreConfigure();
        updatedSettingsSubkeys.push(subKey);
      }

      subKey = "alwaysPostConfigure";
      let updatedAlwaysPostConfigure: boolean | undefined =
        await util.getExpandedSetting<boolean>(subKey);
      if (updatedAlwaysPostConfigure !== alwaysPostConfigure) {
        await readAlwaysPostConfigure();
        updatedSettingsSubkeys.push(subKey);
      }

      subKey = "configurationCachePath";
      let oldConfigurationCachePath = configurationCachePath;
      await readConfigurationCachePath();
      if (oldConfigurationCachePath !== configurationCachePath) {
        // A change in makefile.configurationCachePath should trigger an IntelliSense update
        // only if the extension is not currently reading from a build log.
        extension.getState().configureDirty =
          extension.getState().configureDirty ||
          !buildLog ||
          !util.checkFileExistsSync(buildLog);
        updatedSettingsSubkeys.push(subKey);
      }

      subKey = "makePath";
      let updatedMakePath: string | undefined =
        await util.getExpandedSetting<string>(subKey);
      if (updatedMakePath !== makePath) {
        // Not very likely, but it is safe to consider that a different make tool
        // may produce a different dry-run output with potential impact on IntelliSense,
        // so trigger an update (unless we read from a build log).
        extension.getState().configureDirty =
          extension.getState().configureDirty ||
          !buildLog ||
          !util.checkFileExistsSync(buildLog);
        await readMakePath();
        updatedSettingsSubkeys.push(subKey);
      }

      subKey = "makefilePath";
      let updatedMakefilePath: string | undefined =
        await util.getExpandedSetting<string>(subKey);
      if (updatedMakefilePath) {
        updatedMakefilePath = util.resolvePathToRoot(updatedMakefilePath);
      }
      if (updatedMakefilePath !== makefilePath) {
        // A change in makefile.makefilePath should trigger an IntelliSense update
        // only if the extension is not currently reading from a build log.
        extension.getState().configureDirty =
          extension.getState().configureDirty ||
          !buildLog ||
          !util.checkFileExistsSync(buildLog);
        await readMakefilePath();
        updatedSettingsSubkeys.push(subKey);
      }

      subKey = "makeDirectory";
      let updatedMakeDirectory: string | undefined =
        await util.getExpandedSetting<string>(subKey);
      if (updatedMakeDirectory) {
        updatedMakeDirectory = util.resolvePathToRoot(updatedMakeDirectory);
      }
      if (updatedMakeDirectory !== makeDirectory) {
        // A change in makefile.makeDirectory should trigger an IntelliSense update
        // only if the extension is not currently reading from a build log.
        extension.getState().configureDirty =
          extension.getState().configureDirty ||
          !buildLog ||
          !util.checkFileExistsSync(buildLog);
        await readMakeDirectory();
        updatedSettingsSubkeys.push(subKey);
      }

      subKey = "configurations";
      let updatedMakefileConfigurations: MakefileConfiguration[] | undefined =
        await util.getExpandedSetting<MakefileConfiguration[]>(subKey);
      if (
        !util.areEqual(updatedMakefileConfigurations, makefileConfigurations)
      ) {
        // todo: skip over updating the IntelliSense configuration provider if the current makefile configuration
        // is not among the subobjects that suffered modifications.
        extension.getState().configureDirty = true;
        await readMakefileConfigurations();
        updatedSettingsSubkeys.push(subKey);
      }

      subKey = "dryrunSwitches";
      let updatedDryrunSwitches: string[] | undefined =
        await util.getExpandedSetting<string[]>(subKey);
      if (!util.areEqual(updatedDryrunSwitches, dryrunSwitches)) {
        // A change in makefile.dryrunSwitches should trigger an IntelliSense update
        // only if the extension is not currently reading from a build log.
        extension.getState().configureDirty =
          extension.getState().configureDirty ||
          !buildLog ||
          !util.checkFileExistsSync(buildLog);
        await readDryrunSwitches();
        updatedSettingsSubkeys.push(subKey);
      }

      subKey = "additionalCompilerNames";
      let updatedAdditionalCompilerNames: string[] | undefined =
        await util.getExpandedSetting<string[]>(subKey);
      if (
        !util.areEqual(updatedAdditionalCompilerNames, additionalCompilerNames)
      ) {
        await readAdditionalCompilerNames();
        updatedSettingsSubkeys.push(subKey);
      }

      subKey = "excludeCompilerNames";
      let updatedExcludeCompilerNames: string[] | undefined =
        await util.getExpandedSetting<string[]>(subKey);
      if (!util.areEqual(updatedExcludeCompilerNames, excludeCompilerNames)) {
        await readExcludeCompilerNames();
        updatedSettingsSubkeys.push(subKey);
      }

      subKey = "safeCommands";
      let updatedSafeCommands: string[] | undefined =
        await util.getExpandedSetting<string[]>(subKey);
      if (!util.areEqual(updatedSafeCommands, safeCommands)) {
        readSafeCommands();
        updatedSettingsSubkeys.push(subKey);
      }

      subKey = "configureOnOpen";
      let updatedConfigureOnOpen: boolean | undefined =
        await util.getExpandedSetting<boolean>(subKey);
      if (updatedConfigureOnOpen !== configureOnOpen) {
        await readConfigureOnOpen();
        updatedSettingsSubkeys.push(subKey);
      }

      subKey = "configureOnEdit";
      let updatedConfigureOnEdit: boolean | undefined =
        await util.getExpandedSetting<boolean>(subKey);
      if (updatedConfigureOnEdit !== configureOnEdit) {
        await readConfigureOnEdit();
        updatedSettingsSubkeys.push(subKey);
      }

      subKey = "configureAfterCommand";
      let updatedConfigureAfterCommand: boolean | undefined =
        await util.getExpandedSetting<boolean>(subKey);
      if (updatedConfigureAfterCommand !== configureAfterCommand) {
        await readConfigureAfterCommand();
        updatedSettingsSubkeys.push(subKey);
      }

      subKey = "cleanConfigureOnConfigurationChange";
      let updatedCleanConfigureOnConfigurationChange: boolean | undefined =
        await util.getExpandedSetting<boolean>(subKey);
      if (
        updatedCleanConfigureOnConfigurationChange !==
        cleanConfigureOnConfigurationChange
      ) {
        await readCleanConfigureOnConfigurationChange();
        updatedSettingsSubkeys.push(subKey);
      }

      subKey = "phonyOnlyTargets";
      let updatedPhonyOnlyTargets: boolean | undefined =
        await util.getExpandedSetting<boolean>(subKey);
      if (updatedPhonyOnlyTargets !== phonyOnlyTargets) {
        await readPhonyOnlyTargets();
        updatedSettingsSubkeys.push(subKey);
      }

      subKey = "saveBeforeBuildOrConfigure";
      let updatedSaveBeforeBuildOrConfigure: boolean | undefined =
        await util.getExpandedSetting<boolean>(subKey);
      if (updatedSaveBeforeBuildOrConfigure !== saveBeforeBuildOrConfigure) {
        await readSaveBeforeBuildOrConfigure();
        updatedSettingsSubkeys.push(subKey);
      }

      subKey = "buildBeforeLaunch";
      let updatedBuildBeforeLaunch: boolean | undefined =
        await util.getExpandedSetting<boolean>(subKey);
      if (updatedBuildBeforeLaunch !== buildBeforeLaunch) {
        await readBuildBeforeLaunch();
        updatedSettingsSubkeys.push(subKey);
      }

      subKey = "buildOnSave";
      let updatedBuildOnSave: boolean | undefined =
        await util.getExpandedSetting<boolean>(subKey);
      if (updatedBuildOnSave !== buildOnSave) {
        await readBuildOnSave();
        updatedSettingsSubkeys.push(subKey);
      }

      subKey = "runOnSave";
      let updatedRunOnSave: boolean | undefined =
        await util.getExpandedSetting<boolean>(subKey);
      if (updatedRunOnSave !== runOnSave) {
        await readRunOnSave();
        updatedSettingsSubkeys.push(subKey);
      }

      subKey = "clearOutputBeforeBuild";
      let updatedClearOutputBeforeBuild: boolean | undefined =
        await util.getExpandedSetting<boolean>(subKey);
      if (updatedClearOutputBeforeBuild !== clearOutputBeforeBuild) {
        await readClearOutputBeforeBuild();
        updatedSettingsSubkeys.push(subKey);
      }

      subKey = "ignoreDirectoryCommands";
      let updatedIgnoreDirectoryCommands: boolean | undefined =
        await util.getExpandedSetting<boolean>(subKey);
      if (updatedIgnoreDirectoryCommands !== ignoreDirectoryCommands) {
        await readIgnoreDirectoryCommands();
        updatedSettingsSubkeys.push(subKey);
      }

      subKey = "compileCommandsPath";
      let updatedCompileCommandsPath: string | undefined =
        await util.getExpandedSetting<string>(subKey);
      if (updatedCompileCommandsPath) {
        updatedCompileCommandsPath = util.resolvePathToRoot(
          updatedCompileCommandsPath
        );
      }
      if (updatedCompileCommandsPath !== compileCommandsPath) {
        await readCompileCommandsPath();
        updatedSettingsSubkeys.push(subKey);
      }

      subKey = "panel.visibility";
      let wasLocalDebugEnabled: boolean = isOptionalFeatureEnabled("debug");
      let wasLocalRunningEnabled: boolean = isOptionalFeatureEnabled("run");
      await readFeaturesVisibility();
      if (vscode.workspace.isTrusted) {
        enableOptionallyVisibleCommands();
      }
      let isLocalDebugEnabled: boolean = isOptionalFeatureEnabled("debug");
      let isLocalRunningEnabled: boolean = isOptionalFeatureEnabled("run");
      if (
        wasLocalDebugEnabled !== isLocalDebugEnabled ||
        wasLocalRunningEnabled !== isLocalRunningEnabled
      ) {
        extension._projectOutlineProvider.updateTree();
        updatedSettingsSubkeys.push(subKey);
      }

      // Final updates in some constructs that depend on more than one of the above settings.
      await analyzeConfigureParams();
      await extension._projectOutlineProvider.updateMakePathInfo(
        getConfigurationMakeCommand()
      );
      await extension._projectOutlineProvider.updateMakefilePathInfo(
        getConfigurationMakefile()
      );
      await extension._projectOutlineProvider.updateBuildLogPathInfo(
        getConfigurationBuildLog()
      );

      // Report all the settings changes detected by now.
      // TODO: to avoid unnecessary telemetry processing, evaluate whether the changes done
      // in the object makefile.launchConfigurations and makefile.configurations
      // apply exactly to the current launch configuration, since we don't collect and aggregate
      // information from all the array yet.
      updatedSettingsSubkeys.forEach(async (subKey) => {
        let key: string = keyRoot + "." + subKey;
        logger.message(
          localize("key.setting.changed", "{0} setting changed.", key),
          "Verbose"
        );
        try {
          // For settings that use "." in their name, make sure we send the right object
          // to the telemetry function. Currently, the schema for such a setting
          // is represented differently than the workspace setting value.
          let settingObj: any;
          let workspaceConfiguration: vscode.WorkspaceConfiguration =
            vscode.workspace.getConfiguration(keyRoot);
          if (subKey.includes(".")) {
            const subKeys: string[] = subKey.split(".");
            settingObj = workspaceConfiguration;
            subKeys.forEach((key) => {
              settingObj = settingObj[key];
            });
          } else {
            settingObj = workspaceConfiguration[subKey];
          }

          telemetryProperties = await telemetry.analyzeSettings(
            settingObj,
            key,
            util.thisExtensionPackage().contributes.configuration.properties[
              key
            ],
            false,
            telemetryProperties
          );
        } catch (e) {
          logger.message(e.message);
        }
      });

      if (telemetryProperties && util.hasProperties(telemetryProperties)) {
        telemetry.logEvent("settingsChanged", telemetryProperties);
      }
    }
  });
}

export async function setConfigurationByName(
  configurationName: string
): Promise<void> {
  extension.getState().buildConfiguration = configurationName;
  logger.message(
    localize(
      "setting.configuration",
      "Setting configuration - {0}",
      configurationName
    )
  );
  logger.message(
    localize(
      "re.reading.settings.after.configuration.change",
      "Re-reading settings after configuration change."
    )
  );
  await setCurrentMakefileConfiguration(configurationName);
  // Refresh settings, they may reference variables or commands reading state configuration var (${configuration}).
  await initFromSettings();
  extension._projectOutlineProvider.updateConfiguration(configurationName);
}

export function prepareConfigurationsQuickPick(): string[] {
  const items: string[] = makefileConfigurations.map((k) => {
    return k.name;
  });

  if (items.length === 0) {
    logger.message(
      localize(
        "no.configurations.defined",
        "No configurations defined in makefile.configurations setting."
      )
    );
    items.push("Default");
  }

  return items;
}

// Fill a drop-down with all the configuration names defined by the user in makefile.configurations setting.
// Triggers a cpptools configuration provider update after selection.
export async function setNewConfiguration(): Promise<void> {
  // Cannot set a new makefile configuration if the project is currently building or (pre-)configuring.
  if (make.blockedByOp(make.Operations.changeConfiguration)) {
    return;
  }

  const items: string[] = prepareConfigurationsQuickPick();

  const chosen: string | undefined = await vscode.window.showQuickPick(items);

  if (
    chosen &&
    (chosen !== getCurrentMakefileConfiguration() ||
      !extension.getState().buildConfiguration)
  ) {
    let telemetryProperties: telemetry.Properties | null = {
      state: "makefileConfiguration",
    };
    telemetry.logEvent("stateChanged", telemetryProperties);

    await setConfigurationByName(chosen);

    // Determine whether to configure and which type:
    // - cleanConfigureOnConfigurationChange: true (default) -> always clean configure
    // - cleanConfigureOnConfigurationChange: false AND configureAfterCommand: true -> regular configure
    // - cleanConfigureOnConfigurationChange: false AND configureAfterCommand: false -> don't configure
    if (cleanConfigureOnConfigurationChange !== false) {
      logger.message(
        localize(
          "automatically.clean.reconfiguring.project.after.change",
          "Automatically clean reconfiguring the project after a makefile configuration change."
        )
      );
      await make.cleanConfigure(
        make.TriggeredBy.configureAfterConfigurationChange
      );
    } else if (configureAfterCommand) {
      logger.message(
        localize(
          "automatically.reconfiguring.project.after.change",
          "Automatically reconfiguring the project after a makefile configuration change."
        )
      );
      await make.configure(
        make.TriggeredBy.configureAfterConfigurationChange
      );
    }

    // Refresh telemetry for this new makefile configuration
    // (this will find the corresponding item in the makefile.configurations array
    // and report all the relevant settings of that object).
    // Because of this, the event name is still "settingsChanged", even if
    // we're doing a state change now.
    let keyRoot: string = "makefile";
    let subKey: string = "configurations";
    let key: string = keyRoot + "." + subKey;
    let workspaceConfiguration: vscode.WorkspaceConfiguration =
      vscode.workspace.getConfiguration(keyRoot);
    telemetryProperties = {};

    // We should have at least one item in the configurations array
    // if the extension changes state for launch configuration,
    // but guard just in case.
    let makefileonfigurationSetting: any = workspaceConfiguration[subKey];
    if (makefileonfigurationSetting) {
      try {
        telemetryProperties = await telemetry.analyzeSettings(
          makefileonfigurationSetting,
          key,
          util.thisExtensionPackage().contributes.configuration.properties[key],
          true,
          telemetryProperties
        );
      } catch (e) {
        logger.message(e.message);
      }

      if (telemetryProperties && util.hasProperties(telemetryProperties)) {
        telemetry.logEvent("settingsChanged", telemetryProperties);
      }
    }
  }
}

export async function setTargetByName(targetName: string): Promise<void> {
  currentTarget = targetName;
  let displayTarget: string = targetName ? currentTarget : "Default";
  statusBar.setTarget(displayTarget);
  logger.message(
    localize("setting.target", "Setting target {0}", displayTarget)
  );
  logger.message(
    localize(
      "rereading.settings.after.target.change",
      "Re-reading settings after target change."
    )
  );
  // Refresh settings, they may reference variables or commands reading state target var (${buildTarget}).
  extension.getState().buildTarget = currentTarget;
  await initFromSettings();
  extension._projectOutlineProvider.updateBuildTarget(targetName);
}

// Fill a drop-down with all the target names run by building the makefile for the current configuration
// Triggers a cpptools configuration provider update after selection.
// TODO: change the UI list to multiple selections mode and store an array of current active targets
export async function selectTarget(): Promise<void> {
  // Cannot select a new target if the project is currently building or (pre-)configuring.
  if (make.blockedByOp(make.Operations.changeBuildTarget)) {
    return;
  }

  // warn about an out of date configure state and configure if makefile.configureAfterCommand allows.
  if (
    extension.getState().configureDirty ||
    // The configure state might not be dirty from the last session but if the project is set to skip
    // configure on open and no configure happened yet we still must warn.
    (configureOnOpen === false && !extension.getCompletedConfigureInSession())
  ) {
    logger.message(
      localize(
        "project.needs.configure.to.populate",
        "The project needs a configure to populate the build targets correctly."
      )
    );
    if (configureAfterCommand) {
      let retc: number = await make.configure(
        make.TriggeredBy.configureBeforeTargetChange
      );
      if (retc !== make.ConfigureBuildReturnCodeTypes.success) {
        logger.message(
          localize(
            "build.targets.list.may.not.be.accurate",
            "The build targets list may not be accurate because configure failed."
          )
        );
      }
    }
  }

  // Ensure "all" is always available as a target to select.
  // There are scenarios when "all" might not be present in the list of available targets,
  // for example when the extension is using a build log or dryrun cache of a previous state
  // when a particular target was selected and a dryrun applied on that is producing a subset of targets,
  // making it impossible to select "all" back again without resetting the Makefile Tools state
  // or switching to a different makefile configuration or implementing an editable target quick pick.
  // Another situation where "all" would inconveniently miss from the quick pick is when the user is
  // providing a build log without the required verbosity for parsing targets (-p or --print-data-base switches).
  // When the extension is not reading from build log or dryrun cache, we have logic to prevent
  // "all" from getting lost: make sure the target is not appended to the make invocation
  // whose output is used to parse the targets (as opposed to parsing for IntelliSense or launch targets
  // when the current target must be appended to the make command).
  if (!buildTargets.includes("all")) {
    buildTargets.push("all");
  }

  const chosen: string | undefined = await vscode.window.showQuickPick(
    buildTargets
  );

  if (chosen && chosen !== getCurrentTarget()) {
    const telemetryProperties: telemetry.Properties = {
      state: "buildTarget",
    };
    telemetry.logEvent("stateChanged", telemetryProperties);

    await setTargetByName(chosen);

    if (configureAfterCommand) {
      // The set of build targets remains the same even if the current target has changed
      logger.message(
        localize(
          "automatically.reconfiguring.after.build.target.change",
          "Automatically reconfiguring the project after a build target change."
        )
      );
      await make.cleanConfigure(
        make.TriggeredBy.configureAfterTargetChange,
        false
      );
    }
  }
}

// The 'name' of a launch configuration is a string following this syntax:
//    [cwd]>[binaryPath](binaryArg1,binaryArg2,...)
// These strings are found by the extension while parsing the output of the dry-run or build log,
// which reflect possible different ways of running the binaries built by the makefile.
// TODO: If we find that these strings are not unique (meaning the makefile may invoke
// the given binary in the exact same way more than once), incorporate also the containing target
// name in the syntax (or, since in theory one can write a makefile target to run the same binary
// in the same way more than once, add some number suffix).
export async function setLaunchConfigurationByName(
  launchConfigurationName: string
): Promise<void> {
  // Find the matching entry in the array of launch configurations
  // or generate a new entry in settings if none are found.
  currentLaunchConfiguration = getLaunchConfiguration(launchConfigurationName);
  if (!currentLaunchConfiguration) {
    currentLaunchConfiguration = await stringToLaunchConfiguration(
      launchConfigurationName
    );
    if (currentLaunchConfiguration) {
      // Read again all launch configurations from settings, so that we push this incoming into that array as well
      // because we want to persist the original unexpanded content of launch configurations.
      let workspaceConfiguration: vscode.WorkspaceConfiguration =
        vscode.workspace.getConfiguration("makefile");
      let launchConfigAsInSettings: LaunchConfiguration[] =
        workspaceConfiguration.get<LaunchConfiguration[]>(
          "launchConfigurations"
        ) || [];
      launchConfigAsInSettings.push(currentLaunchConfiguration);
      // Push into the processed 'in-memory' launch configurations array as well.
      launchConfigurations.push(currentLaunchConfiguration);
      await workspaceConfiguration.update(
        "launchConfigurations",
        launchConfigAsInSettings
      );
      logger.message(
        localize(
          "inserting.new.entry.for.launch.configurations",
          "Inserting a new entry for {0} in the array of makefile.launchConfigurations. You may define any additional debug properties for it in settings.",
          launchConfigurationName
        )
      );
    }
  }

  if (currentLaunchConfiguration) {
    logger.message(
      localize(
        "setting.current.launch.target",
        'Setting current launch target "{0}"',
        launchConfigurationName
      )
    );
    extension.getState().launchConfiguration = launchConfigurationName;
    let displayName: string = launchConfigurationDisplayName(
      currentLaunchConfiguration
    );
    statusBar.setLaunchConfiguration(displayName);
  } else {
    if (launchConfigurationName === "") {
      logger.message(
        localize(
          "unsetting.current.launch.configuration",
          "Unsetting the current launch configuration."
        )
      );
    } else {
      logger.message(
        localize(
          "problem.occured.while.analyzing.launch.configuration",
          "A problem occured while analyzing launch configuration name {0}. Current launch configuration is unset.",
          launchConfigurationName
        )
      );
    }
    extension.getState().launchConfiguration = undefined;
    statusBar.setLaunchConfiguration("No launch configuration set");
  }

  // Refresh settings, they may reference variables or commands reading launch targets commands: ${command:makefile.getLaunchTargetPath} and others...
  logger.message(
    localize(
      "re.reading.settings.after.launch.target.changed",
      "Re-reading settings after launch target change."
    )
  );
  await initFromSettings();
  await extension._projectOutlineProvider.updateLaunchTarget(
    currentLaunchConfiguration
      ? launchConfigurationDisplayName(currentLaunchConfiguration)
      : launchConfigurationName
  );
}

// Fill a drop-down with all the launch configurations found for binaries built by the makefile
// under the scope of the current build configuration and target
// Selection updates current launch configuration that will be ready for the next debug/run operation
export async function selectLaunchConfiguration(): Promise<void> {
  // Cannot select a new launch configuration if the project is currently building or (pre-)configuring.
  if (make.blockedByOp(make.Operations.changeLaunchTarget)) {
    return;
  }

  // warn about an out of date configure state and configure if makefile.configureAfterCommand allows.
  if (
    extension.getState().configureDirty ||
    // The configure state might not be dirty from the last session but if the project is set to skip
    // configure on open and no configure happened yet we still must warn.
    (configureOnOpen === false && !extension.getCompletedConfigureInSession())
  ) {
    logger.message(
      localize(
        "project.needs.configure.to.populate",
        "The project needs a configure to populate the launch targets correctly."
      )
    );
    if (configureAfterCommand) {
      let retc: number = await make.configure(
        make.TriggeredBy.configureBeforeLaunchTargetChange
      );
      if (retc !== make.ConfigureBuildReturnCodeTypes.success) {
        logger.message(
          localize(
            "launch.targets.list.may.be.innacurate",
            "The launch targets list may not be accurate because configure failed."
          )
        );
      }
    }
  }

  // In the quick pick, include also any makefile.launchConfigurations entries,
  // as long as they exist on disk and without allowing duplicates.
  let launchTargetsNames: string[] = [...launchTargets];
  launchConfigurations.forEach((launchConfiguration) => {
    if (util.checkFileExistsSync(launchConfiguration.binaryPath)) {
      launchTargetsNames.push(launchConfigurationToString(launchConfiguration));
    }
  });
  launchTargetsNames = util.sortAndRemoveDuplicates(launchTargetsNames);

  // Build QuickPickItems, using name/description from matching launch
  // configurations when available.
  let launchTargetItems: (vscode.QuickPickItem & { id: string })[] =
    launchTargetsNames.map((target) => {
      let matchingConfig: LaunchConfiguration | undefined =
        getLaunchConfiguration(target);
      if (matchingConfig?.name) {
        return {
          label: matchingConfig.name,
          description: matchingConfig.description,
          detail: target,
          id: target,
        };
      }
      return { label: target, id: target };
    });

  let options: vscode.QuickPickOptions = {};
  if (launchTargets.length === 0) {
    options.placeHolder = "No launch targets identified";
  }
  const chosen:
    | (vscode.QuickPickItem & { id: string })
    | undefined = await vscode.window.showQuickPick(launchTargetItems, options);

  if (chosen) {
    let chosenId: string = chosen.id;
    let currentLaunchConfiguration: LaunchConfiguration | undefined =
      getCurrentLaunchConfiguration();
    if (
      !currentLaunchConfiguration ||
      !util.areLaunchConfigurationStringsEqual(
        chosenId,
        launchConfigurationToString(currentLaunchConfiguration)
      )
    ) {
      let telemetryProperties: telemetry.Properties | null = {
        state: "launchConfiguration",
      };
      telemetry.logEvent("stateChanged", telemetryProperties);

      await setLaunchConfigurationByName(chosenId);

      // Refresh telemetry for this new launch configuration
      // (this will find the corresponding item in the makefile.launchConfigurations array
      // and report all the relevant settings of that object).
      // Because of this, the event name is still "settingsChanged", even if
      // we're doing a state change now.
      let keyRoot: string = "makefile";
      let subKey: string = "launchConfigurations";
      let key: string = keyRoot + "." + subKey;
      let workspaceConfiguration: vscode.WorkspaceConfiguration =
        vscode.workspace.getConfiguration(keyRoot);
      telemetryProperties = {};

      // We should have at least one item in the launchConfigurations array
      // if the extension changes state for launch configuration,
      // but guard just in case.
      let launchConfigurationSetting: any = workspaceConfiguration[subKey];
      if (launchConfigurationSetting) {
        try {
          telemetryProperties = await telemetry.analyzeSettings(
            launchConfigurationSetting,
            key,
            util.thisExtensionPackage().contributes.configuration.properties[
              key
            ],
            true,
            telemetryProperties
          );
        } catch (e) {
          logger.message(e.message);
        }

        if (telemetryProperties && util.hasProperties(telemetryProperties)) {
          telemetry.logEvent("settingsChanged", telemetryProperties);
        }
      }
    }
  }
}

// List of targets defined in the makefile project.
// Parsed from the build log, configuration cache or live dry-run output at configure time.
// Currently, this list contains any abstract intermediate target
// (like any object produced by the compiler from a source code file).
// TODO: filter only the relevant targets (binaries, libraries, etc...) from this list.
let buildTargets: string[] = [];
export function getBuildTargets(): string[] {
  return buildTargets;
}
export function setBuildTargets(targets: string[]): void {
  buildTargets = targets;
}

// List of all the binaries built by the current project and all the ways
// they may be invoked (from what cwd, with what arguments).
// This is parsed from the build log, configuration cache or live dry-run output at configure time.
// This is what populates the 'launch targets' quick pick and is different than the
// launch configurations defined in settings.
// A launch configuration extends a launch target with various debugger settings.
// Each launch configuration entry is written in settings by the extension
// when the user actively selects any launch target from the quick pick.
// Then the user can add any of the provided extra attributes (miMode, miDebuggerPath, etc...)
// under that entry. It is possible that not all launch targets have a launch configuration counterpart,
// but if they do it is only one. Technically, we can imagine one launch target may have
// more than one launch configurations defined in settings (same binary, location and arguments debugged
// with different scenarios)) but this is not yet supported because currently the launch configurations
// are uniquely referenced by a string formed by cwd, binary and args (which form a launch target).
// The quick pick is not populated by the launch configurations list because its entries may be
// out of date and most importantly a subset. We want the quick pick to reflect all the possibilities
// that are found available with the current configuration of the project.
let launchTargets: string[] = [];
export function getLaunchTargets(): string[] {
  return launchTargets;
}
export function setLaunchTargets(targets: string[]): void {
  launchTargets = targets;
}
