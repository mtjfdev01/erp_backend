import { ComplaintReferenceCounterBootstrap } from "./complaint-reference-counter.bootstrap";

describe("ComplaintReferenceCounterBootstrap", () => {
  it("creates the counter table and seeds it from existing complaint codes", async () => {
    const query = jest.fn().mockResolvedValue(undefined);
    const transaction = jest.fn(async (callback) =>
      callback({ query } as any),
    );
    const bootstrap = new ComplaintReferenceCounterBootstrap({
      options: { type: "postgres" },
      transaction,
    } as any);

    await bootstrap.onModuleInit();

    expect(transaction).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[0][0]).toContain(
      'CREATE TABLE IF NOT EXISTS "complaint_reference_counters"',
    );
    expect(query.mock.calls[1][0]).toContain('"ticket_tracking_code"');
    expect(query.mock.calls[1][0]).toContain("GREATEST(");
  });

  it("does not run PostgreSQL schema setup for other database types", async () => {
    const transaction = jest.fn();
    const bootstrap = new ComplaintReferenceCounterBootstrap({
      options: { type: "sqlite" },
      transaction,
    } as any);

    await bootstrap.onModuleInit();

    expect(transaction).not.toHaveBeenCalled();
  });
});
