export interface Logger {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

export function jsonLogger(scope: string): Logger {
  const write = (level: "info" | "warn" | "error", obj: object, msg?: string) => {
    const line = JSON.stringify({
      level,
      scope,
      ts: new Date().toISOString(),
      ...(msg ? { msg } : {}),
      ...obj,
    });
    if (level === "error") console.error(line);
    else if (level === "warn") console.warn(line);
    else console.log(line);
  };
  return {
    info: (obj, msg) => write("info", obj, msg),
    warn: (obj, msg) => write("warn", obj, msg),
    error: (obj, msg) => write("error", obj, msg),
  };
}

export const silentLogger: Logger = {
  info() {},
  warn() {},
  error() {},
};
