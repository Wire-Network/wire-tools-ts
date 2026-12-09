import { HttpError } from "@wireio/explorer-shared"

describe("HttpError", () => {
  it("names its status, and keeps it", () => {
    const error = new HttpError(504, "Gateway Timeout")
    expect(error.message).toBe("HTTP 504 Gateway Timeout")
    expect(error.status).toBe(504)
  })

  it("treats a server failure and a rate limit as transient, other statuses not", () => {
    expect([500, 502, 503, 504, 429].every(HttpError.isTransientStatus)).toBe(true)
    expect([400, 403, 404, 413].some(HttpError.isTransientStatus)).toBe(false)
    expect(HttpError.isTransientStatus(Number.NaN)).toBe(false)
  })

  it("is transient only as an HttpError with such a status", () => {
    expect(HttpError.isTransient(new HttpError(503, "Service Unavailable"))).toBe(true)
    expect(HttpError.isTransient(new HttpError(403, "Forbidden"))).toBe(false)
    expect(HttpError.isTransient(new Error("HTTP 503"))).toBe(false)
    expect(HttpError.isTransient(undefined)).toBe(false)
  })
})
