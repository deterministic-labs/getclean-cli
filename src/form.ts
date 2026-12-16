// The one form of a call. The API charges once for a key that it knows, if the request is the same request.
// So the same call has to be one request however it was typed: what is sent and what the key is kept under are both this form.

/** A file of a call: the bytes that were read, and the path they were read from, if it has one. */
export interface FileValue { path?: string; bytes: Buffer }

export const isFile = (value: unknown): value is FileValue => typeof value === "object" && value !== null && Buffer.isBuffer((value as FileValue).bytes);

/** An object of members alone, as JSON gives it. Another kind of object, such as a date, has a JSON form of its own. */
const isPlain = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && [Object.prototype, null].includes(Object.getPrototypeOf(value));

/**
 * A value in one form: the members of each object in the order of their names, and a member that is null or undefined
 * left out, as the API reads a null. A list keeps its own order. A JSON Schema stays as it is, since the order of its
 * properties can have a meaning. A file stays as it is, or becomes what `file` makes of it. Any other value stays as it is.
 */
export function oneForm(value: unknown, file: (file: FileValue) => unknown = given => given): unknown {
  if (isFile(value)) return file(value);
  if (Array.isArray(value)) return value.map(entry => oneForm(entry, file));
  if (!isPlain(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .filter(name => value[name] !== null && value[name] !== undefined)
      .map(name => [name, name === "json_schema" ? value[name] : oneForm(value[name], file)]),
  );
}
