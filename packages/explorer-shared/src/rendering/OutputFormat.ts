/** Every format the explorer prints in (identity enum). */
export enum OutputFormat {
  /** An indented, readable tree, coloured on a terminal. */
  text = "text",
  /** JSON (bigint-safe): pretty, or one document per line when streaming. */
  json = "json"
}
