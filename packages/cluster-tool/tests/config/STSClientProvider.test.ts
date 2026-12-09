import { STSClientProvider } from "@wireio/cluster-tool/config"

const mockStsSend = jest.fn()
jest.mock("@aws-sdk/client-sts", () => ({
  STSClient: jest.fn().mockImplementation(() => ({ send: mockStsSend })),
  GetCallerIdentityCommand: jest
    .fn()
    .mockImplementation((input: unknown) => ({ kind: "GetCallerIdentity", input }))
}))

describe("STSClientProvider.callerAccount", () => {
  beforeEach(() => {
    mockStsSend.mockReset()
  })

  it("reads the caller's partition and account from GetCallerIdentity, once per region", async () => {
    mockStsSend.mockResolvedValue({
      Arn: "arn:aws-us-gov:sts::123456789012:assumed-role/wire-bootstrap/session"
    })
    const account = await STSClientProvider.callerAccount("us-gov-west-1")
    expect(account).toEqual({ partition: "aws-us-gov", accountId: "123456789012" })
    await expect(STSClientProvider.callerAccount("us-gov-west-1")).resolves.toEqual(account)
    expect(mockStsSend).toHaveBeenCalledTimes(1)
  })

  it("refuses an answer with no caller ARN, and asks again next time", async () => {
    mockStsSend.mockResolvedValueOnce({}).mockResolvedValueOnce({
      Arn: "arn:aws:iam::210987654321:user/operator"
    })
    await expect(STSClientProvider.callerAccount("eu-west-1")).rejects.toThrow(
      /returned no caller ARN with an account/
    )
    await expect(STSClientProvider.callerAccount("eu-west-1")).resolves.toEqual({
      partition: "aws",
      accountId: "210987654321"
    })
  })
})
