/**
 * A path that leads out of a directory, itself or through a symbolic link: the
 * file it names is not one of the directory's. An error of the file system,
 * which does not tell whether it is, is never one of these.
 */
export class OutsideDirectoryError extends Error {}
