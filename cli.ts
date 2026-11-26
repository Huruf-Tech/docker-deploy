#!/usr/bin/env -S deno run -A

import { parseArgs as parse } from "@std/cli/parse-args";
import { parse as parseEnv } from "@std/dotenv";
import { basename, join } from "@std/path";
import e, { type inferInput, type inferOutput } from "@oridune/validator";

import { Confirm, Input, Secret, Select } from "@cliffy/prompt";
import { renderTemplate, sh } from "./helpers/utils.ts";

export enum DeployEnv {
  Staging = "staging",
  Development = "development",
  Production = "production",
}

export enum DeployType {
  Patch = "patch",
  Minor = "minor",
  Major = "major",
}

export const deploymentVersionSchema = e.object({
  major: e.number(),
  minor: e.number(),
  patch: e.number(),
});

export const deploymentLogEnvConfigSchema = e.object({
  dockerCompose: e.string(),
  envPaths: e.array(e.string()).min(1),
  preShell: e.optional(e.string()),
  postShell: e.optional(e.string()),
});

export const deploymentLogEnvSchema = e.object({
  buildArgs: e.optional(e.array(e.string())),
  pushArgs: e.optional(e.array(e.string())),
  dockerOrganization: e.string().max(50),
  dockerImage: e.string().max(100),
  dockerCompose: e.string(),
  swarmMode: e.optional(e.boolean()),
  envPaths: e.array(e.string()).min(1),
  version: deploymentVersionSchema,
  versionTag: e.optional(e.string()),
  agentUrls: e.array(e.or([
    e.url(),
    e.object({
      url: e.url(),
    }).extends(e.partial(deploymentLogEnvConfigSchema)),
  ])).min(1),
}).extends(deploymentLogEnvConfigSchema);

export const deploymentLogSchema = e.object({
  name: e.string().max(50),
  staging: e.optional(deploymentLogEnvSchema),
  development: e.optional(deploymentLogEnvSchema),
  production: e.optional(deploymentLogEnvSchema),
});

type TDeploymentLogOutput = inferOutput<
  typeof deploymentLogSchema
>;

export const resolveDeployment = async (
  name: string,
  logPath: string,
): Promise<TDeploymentLogOutput> => {
  try {
    return JSON.parse(await Deno.readTextFile(logPath)) as TDeploymentLogOutput;
  } catch {
    const newDeployment = {
      name,
    } as TDeploymentLogOutput;

    await saveDeployment(logPath, newDeployment);

    return newDeployment;
  }
};

export const saveDeployment = async (
  logPath: string,
  log: TDeploymentLogOutput,
): Promise<void> => {
  await Deno.writeTextFile(
    logPath,
    JSON.stringify(
      log,
      null,
      2,
    ),
  );
};

export const readEnvFiles = async (paths?: string[]) =>
  (await Promise.all(
    (paths?.map((path) => Deno.readTextFile(path).catch(() => ""))) ?? [],
  )).join("\n").trim();

export const readLocalEnv = async (
  key: string,
): Promise<string | undefined> => {
  return Deno.env.get(key) ??
    (await readEnvFiles(["./.env", "./env/.env"])).split("\n").find(
      (line) => line.startsWith(key + "="),
    )?.split("=")[1].trim();
};

export const optsSchema = e.object({
  prompt: e.optional(e.boolean()).default(false),
  name: e.optional(e.string().max(50)),
  deployEnv: e.optional(e.in(Object.values(DeployEnv))),
  deployType: e.optional(e.in(Object.values(DeployType))),
  logPath: e.optional(e.string()).default(
    join(Deno.cwd(), "deployment-logs.json"),
  ),

  deployDirty: e.optional(e.boolean()),
  skipBuild: e.optional(e.boolean()),
  skipPublish: e.optional(e.boolean()),
  skipApply: e.optional(e.boolean()),
  skipCommit: e.optional(e.boolean()),

  secretKey: e.optional(e.string()),

  debug: e.optional(e.boolean()),
}, { allowUnexpectedProps: true });

export const deploy = async (
  opts?: inferInput<typeof optsSchema>,
  init?: Partial<inferInput<typeof deploymentLogEnvSchema>>,
) => {
  const options = await optsSchema.validate(opts);

  if (!options.deployDirty) {
    const output = await sh(
      ["git", "status", "--porcelain"],
    );

    if (output.length) {
      throw new Error(
        `Git staged files detected! Please commit any changes before the deployment!`,
      );
    }
  }

  if (options.prompt) {
    options.deployEnv = await Select.prompt({
      message: "Select deployment environment",
      options: Object.values(DeployEnv),
    }) as DeployEnv;

    options.deployType = await Select.prompt({
      message: "Select deployment type",
      options: Object.values(DeployType),
    }) as DeployType;

    if (
      options.deployEnv === DeployEnv.Production &&
      (await Input.prompt(
          "Are you sure you want to deploy to production? Type (sure)",
        )).toLowerCase() !== "sure"
    ) throw new Error("Deployment has been aborted!");
  }

  const resolvedName = options.name ?? basename(Deno.cwd());

  const log = await resolveDeployment(resolvedName, options.logPath);

  if (!options.deployEnv) {
    throw new Error("A deployment environment is required!");
  }

  const deployEnvDetails = log[options.deployEnv];

  const org = init?.dockerOrganization ??
    deployEnvDetails?.dockerOrganization ??
    (options.prompt
      ? await Input.prompt({
        message: "Provide your docker hub organization/id",
        validate: (value) => value.length > 2 || "Invalid organization",
      })
      : undefined);

  const image = init?.dockerImage ?? deployEnvDetails?.dockerImage ??
    (options.prompt
      ? await Input.prompt({
        message: "Provide your docker image id",
        validate: (value) => value.length > 2 || "Invalid image name",
      })
      : undefined);

  const compose = init?.dockerCompose ?? deployEnvDetails?.dockerCompose ??
    (options.prompt
      ? await Input.prompt({
        message: "Provide your docker compose path",
        default: "./docker-compose.yml",
      })
      : undefined);

  const swarmMode = init?.swarmMode ?? deployEnvDetails?.swarmMode ??
    (options.prompt
      ? await Confirm.prompt({
        message: "Do you want to enable swarm mode?",
        default: false,
      })
      : undefined);

  const envPaths = init?.envPaths ?? deployEnvDetails?.envPaths ??
    (options.prompt
      ? (await Input.prompt({
        message: "Provide the env variable paths",
        default: "./.env",
      })).split(/\s*,\s*/)
      : undefined);

  const agentUrls = init?.agentUrls ?? deployEnvDetails?.agentUrls ??
    (options.prompt
      ? (await Input.prompt({
        message: "Provide the agent url(s). E.g: http://you-host.com:3740,...",
        validate: async (value) => {
          if (
            !(await e.array(e.url()).min(1).test(value.split(/\s*,\s*/)))
          ) return "Invalid agent url(s)";

          return true;
        },
      })).split(/\s*,\s*/)
      : undefined);

  const preDeployCommand = init?.preShell ?? deployEnvDetails?.preShell ??
    (options.prompt && !deployEnvDetails
      ? await Input.prompt({
        message: "Provide your pre-deploy shell command/script",
      })
      : undefined);

  const postDeployCommand = init?.postShell ??
    deployEnvDetails?.postShell ??
    (options.prompt && !deployEnvDetails
      ? await Input.prompt({
        message: "Provide your post-deploy shell command/script",
      })
      : undefined);

  const secretKey = options.secretKey ??
    await readLocalEnv("DOCKER_DEPLOY_SECRET_KEY") ??
    (!options.skipApply && options.prompt
      ? await Secret.prompt({
        message: "Enter agent secret",
      })
      : undefined);

  const resolvedDeployEnvDetails = {
    ...deployEnvDetails,
    version: deployEnvDetails?.version ?? {
      major: 0,
      minor: 0,
      patch: 0,
    },
    versionTag: deployEnvDetails?.versionTag,
    dockerOrganization: org,
    dockerImage: image,
    dockerCompose: compose,
    swarmMode,
    envPaths,
    agentUrls,
  };

  // Increment version
  const version = resolvedDeployEnvDetails!.version;
  const backupVersion = { ...version };

  switch (options.deployType) {
    case DeployType.Major:
      version.major++;
      version.minor = 0;
      version.patch = 0;
      break;

    case DeployType.Minor:
      version.minor++;
      version.patch = 0;
      break;

    case DeployType.Patch:
      version.patch++;
      break;
  }

  const deployEnv = log[options.deployEnv] = await deploymentLogEnvSchema
    .validate(
      resolvedDeployEnvDetails,
    );

  const ImageName = `${deployEnv.dockerImage}-${options.deployEnv}`;
  const ImageVersion = [
    [
      deployEnv.version.major,
      deployEnv.version.minor,
      deployEnv.version.patch,
    ].join("."),
    deployEnv.versionTag,
  ].filter(Boolean).join("-");
  const ImageTag =
    `${deployEnv.dockerOrganization}/${ImageName}:v${ImageVersion}`;

  await saveDeployment(options.logPath, log);

  try {
    if (!options.skipBuild) {
      console.info("Building docker image...");

      await sh(
        [
          "docker",
          "build",
          "-t",
          ImageTag,
          ".",
          ...(deployEnv.buildArgs ?? []),
        ],
      );
    }

    if (!options.skipPublish) {
      console.info("Pushing docker image:", ImageTag);

      // Push docker image to docker hub
      await sh(
        [
          "docker",
          "push",
          ImageTag,
          ...(deployEnv.pushArgs ?? []),
        ],
      );
    }

    if (!options.skipApply) {
      console.info("Starting deployment...");

      let templateData = {
        name: resolvedName,
        environment: options.deployEnv,
        image: ImageTag,
        imageName: ImageName,
        ImageVersion: ImageVersion,
      };

      const getEnv = async (
        paths?: string[],
        prevEnv?: string,
      ): Promise<string> => {
        const overrideEnv = await readEnvFiles(
          paths?.map((path) => renderTemplate(path, templateData)),
        ) || undefined;

        return [prevEnv, overrideEnv].filter((v) => v !== undefined).join("\n")
          .trim();
      };
      const env = await getEnv(deployEnv.envPaths);

      templateData = {
        ...templateData,
        ...(parseEnv(env)),
      };

      const getCompose = async (path: string) =>
        renderTemplate(
          await Deno.readTextFile(
            renderTemplate(path, templateData),
          ),
          templateData,
        );

      const compose = await getCompose(deployEnv.dockerCompose);

      const preShell = renderTemplate(
        preDeployCommand ?? "",
        templateData,
      ).trim();

      const postShell = renderTemplate(
        postDeployCommand ?? "",
        templateData,
      ).trim();

      const basePayload: RequestInit = {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Accept": "application/json",
          "Authorization": "Bearer " + secretKey,
        },
      };

      const deployBody = {
        swarmMode,
        app: resolvedName,
        tag: options.deployEnv,
        compose,
        env,
        preShell,
        postShell,
      };

      const deployPayload: RequestInit = {
        ...basePayload,
        body: JSON.stringify(deployBody),
      };

      const rollbackPayload: RequestInit = {
        ...basePayload,
        body: JSON.stringify({
          swarmMode,
          app: resolvedName,
          tag: options.deployEnv,
        }),
      };

      if (options.debug) {
        console.debug("[debug]:deploy:", deployPayload);
        console.debug("[debug]:rollback:", rollbackPayload);
      }

      const deployedUrls: string[] = [];

      try {
        for (const target of deployEnv.agentUrls) {
          let url: string;

          if (typeof target === "string") {
            url = target;
          } else {
            url = target.url;

            deployBody.compose = target.dockerCompose
              ? await getCompose(target.dockerCompose)
              : deployBody.compose;
            deployBody.env = await getEnv(target.envPaths, deployBody.env);
            deployBody.preShell = target.preShell ?? deployBody.preShell;
            deployBody.postShell = target.postShell ?? deployBody.postShell;
            deployPayload.body = JSON.stringify(deployBody);
          }

          console.info("Deploying:", ImageTag, "on:", url);

          const res = await fetch(new URL("/deploy", url), deployPayload);

          const data = await res.json();

          if (!data.success) {
            throw new Error("Deployment to one of the nodes failed!", {
              cause: data,
            });
          }

          deployedUrls.push(url);
        }
      } catch (error) {
        // Rollback previous deployments
        for (const url of deployedUrls) {
          await fetch(new URL("/rollback", url), rollbackPayload);
        }

        throw error;
      }
    }
  } catch (error) {
    // Rollback version
    log[options.deployEnv]!.version = backupVersion;

    await saveDeployment(options.logPath, log);

    throw error;
  }

  // git commit
  if (!options.skipCommit) {
    await sh(["git", "add", "."]);
    await sh(["git", "commit", "-m", `"Automated deployment: ${ImageTag}"`]);
  }

  console.info("Process completed");
};

if (import.meta.main) {
  const { default: denoConfig } = await import("./deno.json", {
    with: { type: "json" },
  });

  console.info("Docker Deploy Version:", denoConfig.version);

  await deploy({ ...parse(Deno.args), prompt: true });

  Deno.exit();
}
