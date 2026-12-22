module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/src'],
  testMatch: [
    '**/__tests__/**/*.test.ts',
    '**/?(*.)+(spec|test).ts'
  ],
  testPathIgnorePatterns: [
    '/node_modules/',
    '/__tests__/__mocks__/',
    '/__tests__/fixtures/',
    '/__tests__/setup.ts'
  ],
  transform: {
    '^.+\\.(ts|tsx|mjs|js|cjs)$': ['ts-jest', {
      tsconfig: '<rootDir>/tsconfig.test.json',
      diagnostics: {
        warnOnly: true
      }
    }]
  },
  // MSW v2 ships ESM-only deps that jest does not transform by default; the
  // transform above handles js/mjs/cjs, and this whitelist lets those specific
  // packages through (everything else in node_modules stays untransformed).
  // decode-uri-component 0.5.1 is ESM-only (package.json override); the patched query-string
  // requires its .default, so jest must transform it too. css-what 8 is ESM-only and
  // cheerio-select require()s it (Node loads it natively; Jest's CommonJS runtime does not).
  // parse5 8 (package.json override, GHSA-wp8c-jm64-5g84) and its entities 9 are ESM-only the same way.
  transformIgnorePatterns: [
    '/node_modules/(?!(css-what|parse5|entities|decode-uri-component|msw|@mswjs|@open-draft|@bundled-es-modules|until-async|rettime|strict-event-emitter|headers-polyfill|outvariant|is-node-process|tough-cookie|graphql)/)'
  ],
  collectCoverageFrom: [
    'src/**/*.ts',
    '!src/**/*.d.ts',
    '!src/index.ts',
    '!src/initiator/run.ts',  // process entrypoint (wiring only), like src/index.ts
    '!src/crawler/run.ts',    // process entrypoint (wiring only), like src/initiator/run.ts
    '!src/utils/logger.ts',
    '!src/gen/**',            // buf codegen output (proto/), checked by the CI drift step instead
    '!src/__tests__/**',  // Exclude all test files and mocks
  ],
  coverageDirectory: 'coverage',
  coverageReporters: [
    'text',
    'lcov',
    'html'
  ],
  // Coverage minimum: a run that falls below any of these fails (measured 2026-10-25:
  // statements 97.85, branches 94.36, functions 96.00, lines 98.44; floored). Raise when coverage rises.
  coverageThreshold: {
    global: {
      statements: 97,
      branches: 94,
      functions: 96,
      lines: 98
    }
  },
  setupFilesAfterEnv: ['<rootDir>/src/__tests__/setup.ts'],
  testTimeout: 30000,
  maxWorkers: 4,
  forceExit: true, // Force Jest to exit after all tests complete

  // Enhanced Puppeteer Mocking + ESM-import resolution.
  // Source is now pure ESM (NodeNext): relative imports carry explicit `.js`
  // extensions. Tests still run through ts-jest's CommonJS transform (so
  // jest.mock hoisting keeps working), so we strip the trailing `.js` from
  // relative specifiers back to the `.ts` source. The puppeteer mock mapping
  // MUST stay first — moduleNameMapper is evaluated top-to-bottom.
  moduleNameMapper: {
    '^puppeteer$': '<rootDir>/src/__tests__/__mocks__/puppeteer.ts',
    '^@figurecollecting/scraper-plugin-contract$': '<rootDir>/packages/plugin-contract/src/index.ts',
    '^(\\.{1,2}/.*)\\.js$': '$1'
  },
  
  // Comprehensive Mock Management
  clearMocks: true,
  resetMocks: true,
  restoreMocks: true,
  
  // Performance and Stability Enhancements
  bail: false, // Allow all test suites to run even if some fail
  verbose: true,

  // `default` keeps the normal output; the watchdog adds nothing to a healthy run
  // and fails a stalled one fast, naming the suites still in flight. It is armed on
  // CI only (see jest.hangWatchdog.cjs), because a wedged worker otherwise runs
  // silently to GitHub's 6-hour job cap and leaves no evidence behind.
  reporters: ['default', '<rootDir>/jest.hangWatchdog.cjs'],
  

};