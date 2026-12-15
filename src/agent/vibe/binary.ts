import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

type BinaryLookup = {
	env: Record<string, string | undefined>;
	platform: NodeJS.Platform;
	homeDir: string;
	cwd?: string;
	isExecutable: (path: string) => boolean;
};

type SearchSpec = {
	paths: path.PlatformPath;
	names: string[];
	knownDirs: string[];
};

function getWindowsSearchSpec(homeDir: string): SearchSpec {
	const paths = path.win32;
	return {
		paths,
		// The agent-socket channel does not exist on Windows, so the
		// availability gate (src/server/vibe-config.ts) never offers the
		// provider there; discovery exists for the future port. uv and
		// pipx default to %USERPROFILE%\.local\bin, same as on POSIX.
		names: ["vibe.exe"],
		knownDirs: [paths.join(homeDir, ".local", "bin")],
	};
}

function getPosixSearchSpec(homeDir: string): SearchSpec {
	const paths = path.posix;
	return {
		paths,
		names: ["vibe"],
		knownDirs: [
			// uv tool install / pipx install both default to ~/.local/bin
			// (the spike's install: uv → ~/.local/bin/vibe).
			paths.join(homeDir, ".local", "bin"),
			"/usr/local/bin",
		],
	};
}

export function resolveVibeBinary({ env, platform, homeDir, cwd = process.cwd(), isExecutable }: BinaryLookup): string | null {
	const { paths, names, knownDirs } = platform === "win32"
		? getWindowsSearchSpec(homeDir)
		: getPosixSearchSpec(homeDir);

	const pathDirs = (env.PATH ?? "").split(paths.delimiter).filter(Boolean);

	for (const name of names) {
		for (const dir of [...pathDirs, ...knownDirs]) {
			// Discovery is relative to the server cwd; probes/model work use
			// different directories and must receive the same absolute identity.
			const candidate = paths.resolve(cwd, dir, name);
			if (isExecutable(candidate)) return candidate;
		}
	}

	return null;
}

function isExecutableFile(filePath: string): boolean {
	try {
		fs.accessSync(filePath, fs.constants.X_OK);
		return fs.statSync(filePath).isFile();
	} catch {
		return false;
	}
}

export function getVibeBinary(): string | null {
	return resolveVibeBinary({
		env: process.env,
		platform: process.platform,
		homeDir: os.homedir(),
		isExecutable: isExecutableFile,
	});
}
