/** Write a complete JSON document before a command can exit, including on a pipe. */
export function writeJson(value: unknown, space?: number): Promise<void> {
  return writeJsonText(`${JSON.stringify(value, null, space)}\n`);
}

/** Also used for documents whose serialization is defined elsewhere (re-pull plan files). */
export async function writeJsonText(text: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    process.stdout.write(text, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}
