import { spawn } from "node:child_process";

/** The program that opens a URL in the user's browser. An argv, never a shell line: the URL is one argument. */
export function browserCommand(
  platform: NodeJS.Platform,
  url: string,
): { cmd: string; args: string[] } {
  if (platform === "darwin") return { cmd: "open", args: [url] };
  if (platform === "win32") return { cmd: "rundll32", args: ["url.dll,FileProtocolHandler", url] };
  return { cmd: "xdg-open", args: [url] };
}

/** true when the opener started and did not fail within a few seconds. Never throws. */
export function openUrl(
  url: string,
  platform: NodeJS.Platform,
  env: Record<string, string | undefined>,
): Promise<boolean> {
  const headless =
    platform !== "darwin" &&
    platform !== "win32" &&
    (env.DISPLAY ?? "") === "" &&
    (env.WAYLAND_DISPLAY ?? "") === "";
  if (headless) return Promise.resolve(false);
  const { cmd, args } = browserCommand(platform, url);
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: "ignore", detached: true });
    const timer = setTimeout(() => resolve(true), 3000);
    child.on("error", () => {
      clearTimeout(timer);
      resolve(false);
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve(code === 0);
    });
    child.unref();
  });
}
