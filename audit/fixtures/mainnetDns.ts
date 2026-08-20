// R21-I1 — shim so audit/round8-*/ can be collected. See audit/_fixture.ts for the
// full explanation: the round-8 folders were moved out of tests/ with their
// relative imports intact, so `../fixtures/mainnetDns` went dead and six spec
// files failed to collect. Re-export rather than rewrite, so the round-8 evidence
// files stay byte-identical to what the round-8 reports cite.
export * from '../../tests/fixtures/mainnetDns';
