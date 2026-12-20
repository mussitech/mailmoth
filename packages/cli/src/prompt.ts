import { Readable } from "node:stream";
import { readCapped } from "./util.ts";

const MAX_SECRET_BYTES = 4096;

/** The secret from a pipe (`... | mailmoth set-secret`), bounded. Never from argv. */
export async function readSecretFromPipe(stream: Readable): Promise<string> {
  const text = await readCapped(Readable.toWeb(stream), MAX_SECRET_BYTES);
  if (text === null) throw new Error("Input is too long for an API key.");
  return text.trim();
}

/** Hidden prompt on a TTY: nothing is echoed. */
export function readSecretHidden(
  input: Readable & { setRawMode(mode: boolean): unknown },
  output: { write(text: string): unknown },
): Promise<string> {
  return new Promise((resolve, reject) => {
    output.write("API key (input hidden): ");
    let buf = "";
    const done = (fn: () => void) => {
      input.setRawMode(false);
      input.pause();
      input.off("data", onData);
      input.off("end", onEnd);
      output.write("\n");
      fn();
    };
    const onEnd = () => done(() => resolve(buf.trim()));
    const onData = (d: Buffer) => {
      // Terminals wrap pasted text in ESC[200~ ... ESC[201~: drop the markers, keep the text.
      const text = d.toString("utf8").replaceAll("\u001b[200~", "").replaceAll("\u001b[201~", "");
      for (const ch of text) {
        if (ch === "\r" || ch === "\n") return done(() => resolve(buf.trim()));
        if (ch === "\u0003") return done(() => reject(new Error("Cancelled.")));
        if (ch === "\u007f" || ch === "\b") buf = buf.slice(0, -1);
        else if (ch >= " " && buf.length < MAX_SECRET_BYTES) buf += ch;
      }
    };
    input.setRawMode(true);
    input.resume();
    input.on("data", onData);
    input.on("end", onEnd);
  });
}
