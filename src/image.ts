import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { home } from "./config.ts";
import { imageType } from "./llm.ts";
import { isInside, object, runProcess, str, type Tool } from "./tools.ts";

const KEEP = 50;

export const IMAGE_TOOL: Tool = {
  name: "view_image",
  description: "Показывает тебе картинку из файла: фото, скрытую надпись, QR-код, график, слой после обработки. Мелкое вырезай через x, y, width, height, фрагмент увеличится. Точный текст с картинки перепроверяй программой, например zbarimg или tesseract.",
  parameters: object({
    path: str("Путь к файлу"),
    x: { type: "integer" }, y: { type: "integer" }, width: { type: "integer" }, height: { type: "integer" },
  }, ["path"]),
  risk: async (a, c) => ((await isInside(c.cwd, a.path)) ? "safe" : "risky"),
  preview: (a) => a.path + (a.width ? ` ${a.x ?? 0},${a.y ?? 0} ${a.width}x${a.height}` : ""),
  run: async (a, c) => {
    if (!c.image) throw new Error("Картинки сейчас недоступны");
    const src = resolve(c.cwd, a.path);
    const size = statSync(src).size;
    const dir = join(home(), "images");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const old = readdirSync(dir).sort();
    for (const f of old.slice(0, Math.max(0, old.length - KEEP))) rmSync(join(dir, f), { force: true });
    const crop = !!(a.width && a.height);
    const out = join(dir, `${Date.now()}.png`);
    // Точки не сглаживаем: в стеганографии и пиксельных надписях важна каждая.
    const args = [`${src}[0]`, ...(crop ? ["-crop", `${a.width}x${a.height}+${a.x ?? 0}+${a.y ?? 0}`, "+repage", "-filter", "point", "-resize", "1200x1200"] : ["-resize", "1568x1568>"]), out];
    let why = "";
    for (const cmd of ["magick", "convert"]) {
      const r = await runProcess(cmd, args, { cwd: "/", env: process.env, signal: c.signal, seconds: 60 }).catch((e: Error) => (c.signal.throwIfAborted(), { code: 1, output: e.message }));
      if (r.code === 0) {
        c.image(out, `Картинка ${a.path}${crop ? `, фрагмент ${a.width}x${a.height} от точки ${a.x ?? 0},${a.y ?? 0}` : ""}, открыта через view_image.`);
        return "Картинка показана следующим сообщением";
      }
      why ||= r.output.trim().slice(0, 300);
    }
    if (crop || !imageType(readFileSync(src)) || size > 5_000_000) throw new Error(`Не удалось подготовить картинку: ${why}. Нужен ImageMagick, а файл должен быть исправной картинкой`);
    copyFileSync(src, out);
    c.image(out, `Картинка ${a.path}, открыта через view_image.`);
    return "Картинка показана следующим сообщением";
  },
};
