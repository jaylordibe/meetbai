/** Module ownership, enforced. docs/architecture.md explains each boundary. */
module.exports = {
  forbidden: [
    { name: 'no-circular', severity: 'error', from: {}, to: { circular: true } },
    {
      name: 'openai-stays-in-its-adapters',
      comment: 'Provider payloads and errors must not leak past the adapter that owns them.',
      severity: 'error',
      from: { pathNot: '^src/(voice|accountability)/openai/' },
      to: { path: 'node_modules/openai' },
    },
    {
      name: 'adapters-are-wired-only-by-their-module',
      severity: 'error',
      from: { pathNot: '^src/((transport|voice|accountability)/[^/]+\\.module\\.ts$|(transport|voice|accountability)/(recall|simulated|openai|webpage)/|cli\\.ts$|operations/)' },
      to: { path: '^src/(transport|voice|accountability)/(recall|simulated|openai|webpage)/' },
    },
    {
      name: 'domain-does-not-know-operators',
      severity: 'error',
      from: { pathNot: '^src/(operations/|cli\\.ts$)' },
      to: { path: '^src/operations/' },
    },
    {
      name: 'authorization-depends-only-on-the-database',
      severity: 'error',
      from: { path: '^src/authorization/' },
      to: { path: '^src/', pathNot: '^src/(authorization|database)/' },
    },
  ],
  options: { doNotFollow: { path: 'node_modules' }, tsPreCompilationDeps: true, tsConfig: { fileName: 'tsconfig.json' }, exclude: { path: '\\.spec\\.ts$' } },
};
