import {
  AddressBook,
  LiqEthOperators,
  StakingOperatorVerdict,
  StakingValidatorStage,
  StateEntryKind,
  type DecodedValue,
  type StakingValidator,
  type StateEntry
} from "@wireio/explorer-shared"
import { ChainKind } from "@wireio/opp-typescript-models"
import { ethers } from "ethers"

const Deployer = ethers.getAddress("0x8950f8c02fc146068f05c795b6bc313a90290800"),
  Other = ethers.getAddress("0x22abc0da6dd4a6b36c7007ec06fdf8f89552a2e8"),
  Purse = ethers.getAddress("0x00000000000000000000000000000000000000f5"),
  Ether = 10n ** 18n

/** A view entry answering `value`. */
function entry(name: string, value: DecodedValue): StateEntry {
  return { kind: StateEntryKind.view, name, value }
}

/** A view entry that reverted with `error`. */
function reverted(name: string, error: string): StateEntry {
  return { kind: StateEntryKind.view, name, error: { name: error, arguments: [] } }
}

/** What differs between the operators the tests read. */
interface OperatorFields {
  address?: string
  purse?: string
  penalties?: bigint
  bond?: bigint
  reserved?: bigint
  spare?: StateEntry
}

/** One operator as the reader returns it. */
function operatorRead(fields: OperatorFields = {}): LiqEthOperators.OperatorRead {
  const { address = Deployer, purse = Purse, penalties = 0n, bond = 64n * Ether, reserved = 32n * Ether, spare = entry(LiqEthOperators.SpareFunction, 1n) } = fields
  return {
    address,
    record: entry(LiqEthOperators.OperatorFunction, { bondShares: bond, penalties, depositFees: 3n, purse }),
    bondTokens: entry(LiqEthOperators.BondTokensFunction, bond),
    reserved: entry(LiqEthOperators.ReservedFunction, reserved),
    spare
  }
}

/** A validator of `operator` in `stage`. */
function validator(operator: string, stage: StakingValidatorStage): StakingValidator {
  return { chain: ChainKind.EVM, stage, id: "0x01", pubkey: "0x02", operator: { address: operator }, indexRecorded: false }
}

describe("LiqEthOperators", () => {
  describe("verdictOf", () => {
    it("lets an operator add a key when its bond covers one more and it owes nothing", () => {
      expect(LiqEthOperators.verdictOf(operatorRead())).toEqual({ verdict: StakingOperatorVerdict.spare })
    })

    it("says the bond is fully reserved when it covers no more keys", () => {
      expect(LiqEthOperators.verdictOf(operatorRead({ spare: entry(LiqEthOperators.SpareFunction, 0n) }))).toEqual({
        verdict: StakingOperatorVerdict.fullyReserved
      })
    })

    it("names outstanding penalties before spare bond", () => {
      expect(LiqEthOperators.verdictOf(operatorRead({ penalties: 1n })).verdict).toBe(StakingOperatorVerdict.penaltiesOutstanding)
    })

    it("calls an operator without a purse, or one the contract says is not initialized, not bonded", () => {
      expect(LiqEthOperators.verdictOf(operatorRead({ purse: ethers.ZeroAddress })).verdict).toBe(StakingOperatorVerdict.notBonded)
      expect(
        LiqEthOperators.verdictOf(operatorRead({ spare: reverted(LiqEthOperators.SpareFunction, LiqEthOperators.NotInitializedError) })).verdict
      ).toBe(StakingOperatorVerdict.notBonded)
    })

    it("names a purse shortfall", () => {
      expect(
        LiqEthOperators.verdictOf(operatorRead({ spare: reverted(LiqEthOperators.SpareFunction, LiqEthOperators.PurseShortfallError) })).verdict
      ).toBe(StakingOperatorVerdict.purseShortfall)
    })

    it("says the capacity is unreadable, with the error, when it reverted otherwise or was not read", () => {
      expect(LiqEthOperators.verdictOf(operatorRead({ spare: reverted(LiqEthOperators.SpareFunction, "Panic") }))).toEqual({
        verdict: StakingOperatorVerdict.unreadable,
        error: "Panic"
      })
      expect(LiqEthOperators.verdictOf({ ...operatorRead(), spare: undefined })).toEqual({
        verdict: StakingOperatorVerdict.unreadable,
        error: `${LiqEthOperators.SpareFunction} was not read`
      })
    })
  })

  describe("hasPurse", () => {
    it("is true only for a record naming a purse other than the zero address", () => {
      expect(LiqEthOperators.hasPurse(entry(LiqEthOperators.OperatorFunction, { purse: Purse }))).toBe(true)
      expect(LiqEthOperators.hasPurse(entry(LiqEthOperators.OperatorFunction, { purse: ethers.ZeroAddress }))).toBe(false)
      expect(LiqEthOperators.hasPurse(reverted(LiqEthOperators.OperatorFunction, "Panic"))).toBe(false)
      expect(LiqEthOperators.hasPurse(undefined)).toBe(false)
    })
  })

  describe("build", () => {
    const addressBook = new AddressBook().set(ChainKind.EVM, Deployer, "deployer").set(ChainKind.EVM, Other, "X")

    it("gives each operator its bond, reservation, spare keys, fees, purse and keys by stage, in the token's symbol", () => {
      const [operator] = LiqEthOperators.build({
        operators: [operatorRead({ address: Deployer.toLowerCase() })],
        validators: [
          validator(Deployer.toLowerCase(), StakingValidatorStage.active),
          validator(Deployer, StakingValidatorStage.active),
          validator(Deployer, StakingValidatorStage.deposited),
          validator(Other, StakingValidatorStage.active)
        ],
        addressBook,
        tokenSymbol: "liqETH"
      })
      expect(operator).toEqual({
        chain: ChainKind.EVM,
        operator: { address: Deployer, label: "deployer" },
        bond: { value: 64n * Ether, symbol: "liqETH", decimals: 18 },
        reserved: { value: 32n * Ether, symbol: "liqETH", decimals: 18 },
        spareKeys: 1,
        penalties: { value: 0n, symbol: "liqETH", decimals: 18 },
        depositFees: { value: 3n, symbol: "liqETH", decimals: 18 },
        purse: { address: Purse },
        keys: { [StakingValidatorStage.active]: 2, [StakingValidatorStage.deposited]: 1 },
        canAddKey: true,
        verdict: StakingOperatorVerdict.spare
      })
    })

    it("lists those that can add a key first, then by name; an unreadable one carries its error and no purse when it has none", () => {
      const operators = LiqEthOperators.build({
        operators: [
          operatorRead({ address: Deployer, spare: entry(LiqEthOperators.SpareFunction, 0n) }),
          operatorRead({ address: Purse, purse: ethers.ZeroAddress, spare: reverted(LiqEthOperators.SpareFunction, "Panic") }),
          operatorRead({ address: Other })
        ],
        validators: [],
        addressBook,
        tokenSymbol: "liqETH"
      })
      expect(operators.map(({ operator, verdict }) => [operator.label ?? operator.address, verdict])).toEqual([
        ["X", StakingOperatorVerdict.spare],
        [Purse, StakingOperatorVerdict.notBonded],
        ["deployer", StakingOperatorVerdict.fullyReserved]
      ])
      expect(operators[1].purse).toBeUndefined()
      expect(operators[1].spareKeys).toBe(0)
      expect(operators[2].keys).toEqual({})
    })
  })
})
