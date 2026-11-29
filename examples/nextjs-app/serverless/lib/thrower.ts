// The app's own code that fails: both routes call it, so each error's innermost frame is here.
export function explode(where: string): never {
  throw new Error(`example error from ${where}`);
}
