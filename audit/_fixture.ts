// R21-I1 — shim so audit/round8-*/ can be collected.
//
// The 27 spec files in audit/round8-full, audit/round8-security and
// audit/round8-swarm were written when those folders lived under tests/, so they
// all `import ... from '../_fixture'`. When they were moved under audit/ that
// import went dead: there was no audit/_fixture. Every one of those files failed
// to COLLECT with "Failed to load url ../_fixture".
//
// Nothing ever noticed, because the root vitest config only included tests/** and
// the round-8 folders are the three audit folders that never got their own
// vitest.config.ts — so no command in the repo pointed at them at all. That is
// 27 files of round-8 evidence that has not executed since the move.
//
// Re-exporting is preferred over rewriting 27 import lines: it keeps the specs
// byte-identical to the evidence the round-8 reports cite.
export * from '../tests/_fixture';
