import { DataSource } from "typeorm";
import { TasksSchemaBootstrap } from "./tasks-schema.bootstrap";

describe("TasksSchemaBootstrap", () => {
  it("adds the optional initiative column on PostgreSQL", async () => {
    const query = jest.fn().mockResolvedValue(undefined);
    const dataSource = {
      options: { type: "postgres" },
      query,
    } as unknown as DataSource;

    const bootstrap = new TasksSchemaBootstrap(dataSource);
    await bootstrap.onModuleInit();

    expect(query).toHaveBeenCalledTimes(3);
    expect(query.mock.calls[2][0]).toContain(
      'ADD COLUMN IF NOT EXISTS "initiative_id" integer DEFAULT NULL',
    );
  });

  it("does not run PostgreSQL DDL for other database types", async () => {
    const query = jest.fn();
    const dataSource = {
      options: { type: "sqlite" },
      query,
    } as unknown as DataSource;

    await new TasksSchemaBootstrap(dataSource).onModuleInit();

    expect(query).not.toHaveBeenCalled();
  });
});
