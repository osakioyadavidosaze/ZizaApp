export function isMissingStorageObject(error: { message?: string; statusCode?: string }) {
  return error.statusCode === "404" || error.message?.toLowerCase().includes("object not found") === true;
}
