/** @param {string} name */
export function validVpsBranchName(name) {
  return name.length <= 180 && /^[a-zA-Z0-9][a-zA-Z0-9_./-]*$/.test(name)
    && !/^(?:HEAD|FETCH_HEAD|ORIG_HEAD|MERGE_HEAD|CHERRY_PICK_HEAD|REBASE_HEAD|AUTO_MERGE)$/i.test(name)
    && !/^(?:devbrain|refs)(?:\/|$)/i.test(name) && !name.includes("..") && !name.endsWith(".")
    && name.split("/").every((part) => part && !part.startsWith(".") && !part.endsWith(".lock"));
}
