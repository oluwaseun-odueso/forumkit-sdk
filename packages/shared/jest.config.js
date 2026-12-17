export default {
  preset: 'ts-jest/presets/default-esm',
  testEnvironment: 'node',
  extensionsToTreatAsEsm: ['.ts'],
  moduleNameMapper: {
    '^(\\.{1,2}/.*)\\.js$': '$1',
    '^@forumkit/types$': '<rootDir>/../types/src/index.ts',
  },
  transform: {
    '^.+\\.ts$': ['ts-jest', {
      useESM: true,
      tsconfig: { moduleResolution: 'Node16', module: 'Node16', isolatedModules: true },
    }],
  },
  testMatch: ['<rootDir>/src/**/*.test.ts'],
};
