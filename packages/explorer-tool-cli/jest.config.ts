const config = {
  displayName: "explorer-tool-cli",
  testEnvironment: "node",
  roots: ["<rootDir>/tests"],
  testMatch: ["**/*.test.ts"],
  transform: {
    "^.+\\.ts$": [
      "ts-jest",
      {
        tsconfig: "<rootDir>/../../etc/tsconfig/tsconfig.base.jest.json"
      }
    ]
  },
  moduleNameMapper: {
    "^(\\.{1,2}/.*)\\.js$": "$1",
    "^@wireio/cluster-tool-shared$":
      "<rootDir>/../cluster-tool-shared/src/index",
    "^@wireio/cluster-tool-shared/(.*)$":
      "<rootDir>/../cluster-tool-shared/src/$1",
    "^@wireio/cluster-tool$": "<rootDir>/../cluster-tool/src/index",
    "^@wireio/cluster-tool/(.*)$": "<rootDir>/../cluster-tool/src/$1",
    "^@wireio/debugging-shared$": "<rootDir>/../debugging-shared/src/index",
    "^@wireio/debugging-shared/(.*)$": "<rootDir>/../debugging-shared/src/$1",
    "^@wireio/explorer-shared$": "<rootDir>/../explorer-shared/src/index",
    "^@wireio/explorer-shared/(.*)$": "<rootDir>/../explorer-shared/src/$1",
    "^@wireio/explorer-tool-cli$": "<rootDir>/src/index",
    "^@wireio/explorer-tool-cli/(.*)$": "<rootDir>/src/$1"
  }
}

export default config
