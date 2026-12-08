import {
  BeaconClient,
  StakingInspector,
  StakingInspectorEVM,
  StakingOperatorVerdict,
  StakingValidatorStage,
  type StakingOperator,
  type StakingValidator
} from "@wireio/explorer-shared"
import type { ChainInspectorEVM } from "@wireio/explorer-shared/inspectors/evm"
import { ChainKind } from "@wireio/opp-typescript-models"
import { ethers } from "ethers"

import { createDeployment } from "./ethereum/stakingFixtures.js"

const Deployer = ethers.getAddress("0x8950f8c02fc146068f05c795b6bc313a90290800"),
  X = ethers.getAddress("0x22abc0da6dd4a6b36c7007ec06fdf8f89552a2e8")

/** A validator of `operator` (labelled `label`) in `stage`. */
function validator(stage: StakingValidatorStage, operator: string, label?: string): StakingValidator {
  return { chain: ChainKind.EVM, stage, id: `${stage}-${operator}`, pubkey: "0x", operator: { address: operator, ...(label != null && { label }) }, indexRecorded: false }
}

/** An operator that can, or cannot, add a key. */
function operator(address: string, canAddKey: boolean): StakingOperator {
  return { operator: { address }, canAddKey, verdict: canAddKey ? StakingOperatorVerdict.spare : StakingOperatorVerdict.fullyReserved } as StakingOperator
}

describe("StakingInspector", () => {
  describe("create", () => {
    it("creates Ethereum's staking views over the context's inspector", () => {
      const close = jest.fn(),
        context: StakingInspector.Context = {
          network: { name: "hoodi-test", profile: { ethereum: { beacon: [] } } } as StakingInspector.Context["network"],
          registry: createDeployment().registry,
          beacon: BeaconClient.create([]),
          logs: undefined,
          balances: undefined,
          createInspector: jest.fn(() => ({ close }) as unknown as ChainInspectorEVM)
        },
        inspector = StakingInspector.create(ChainKind.EVM, context, { block: 5 })
      expect(inspector).toBeInstanceOf(StakingInspectorEVM)
      expect(inspector.chain).toBe(ChainKind.EVM)
      inspector.close()
      expect(close).toHaveBeenCalledTimes(1)
    })

    it("refuses Solana, which has no staking views yet, before anything is created", () => {
      expect(() => StakingInspector.create(ChainKind.SVM, undefined)).toThrow(StakingInspector.SolanaNotSupported)
    })
  })

  describe("assertSupported", () => {
    it("accepts Ethereum and refuses every other chain", () => {
      expect(() => StakingInspector.assertSupported(ChainKind.EVM)).not.toThrow()
      expect(() => StakingInspector.assertSupported(ChainKind.SVM)).toThrow("Solana staking is not supported yet")
      expect(() => StakingInspector.assertSupported(ChainKind.WIRE)).toThrow("no staking views for chain kind WIRE")
    })
  })

  describe("selectValidators", () => {
    const validators = [
      validator(StakingValidatorStage.registered, Deployer, "deployer"),
      validator(StakingValidatorStage.active, Deployer, "deployer"),
      validator(StakingValidatorStage.deposited, X)
    ]

    it("keeps all without a selection", () => {
      expect(StakingInspector.selectValidators(validators)).toEqual(validators)
    })

    it("keeps the stages asked for", () => {
      expect(StakingInspector.selectValidators(validators, { stages: [StakingValidatorStage.active, StakingValidatorStage.deposited] })).toEqual([
        validators[1],
        validators[2]
      ])
    })

    it("keeps the operators asked for, by address in any case or by label", () => {
      expect(StakingInspector.selectValidators(validators, { operators: [X.toLowerCase()] })).toEqual([validators[2]])
      expect(StakingInspector.selectValidators(validators, { operators: ["DEPLOYER"], stages: [StakingValidatorStage.active] })).toEqual([validators[1]])
      expect(StakingInspector.selectValidators(validators, { operators: ["nobody"] })).toEqual([])
    })
  })

  describe("selectOperators", () => {
    it("keeps every operator, or only those that can add a key", () => {
      const operators = [operator(Deployer, false), operator(X, true)]
      expect(StakingInspector.selectOperators(operators)).toEqual(operators)
      expect(StakingInspector.selectOperators(operators, { canAddOnly: true })).toEqual([operators[1]])
    })
  })
})
