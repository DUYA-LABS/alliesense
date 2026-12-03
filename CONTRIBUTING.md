# Contributing

1. **No silent overwrites.** Changes to the merge keep the three-way rule (base, Postgres, HubSpot) and record
   every conflict. Add a test for each new case in `test/merge.test.ts` or `test/sync.test.ts`.
2. **Safe to repeat.** Every step may run twice after a crash or retry. Never create in HubSpot without looking
   for the record first.
3. **Follow HubSpot's documented shapes.** The simulator (`src/hubspot/mock.ts`) mirrors only documented
   behaviour; if you add an endpoint to the client, add it there too.
4. **Tests first.** `npm test` and `npm run typecheck` must pass. CI also runs the tests on a real Postgres.
