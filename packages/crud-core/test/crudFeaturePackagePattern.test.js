import assert from "node:assert/strict";
import test from "node:test";
import { createPackageTestKnex, startTestFeatures } from "@jskit-ai/resource-runtime/test";
import { createRouter } from "../../kernel/server/http/lib/router.js";
import { CrudContractsProvider } from "../src/server/crudContracts.js";
import { BooksFeature } from "../patterns/crud-feature-package/example/packages/books/src/server/BooksFeature.js";
import { bookCrud, bookResource } from "../patterns/crud-feature-package/example/packages/books/src/shared/bookResource.js";

// SQLite in memory, or on a DB_CLIENT=pg or mysql2 run a schema or database of its own (see createPackageTestKnex).
const testKnex = (t) => createPackageTestKnex(t, { environment: process.env });

test("the pattern's BooksFeature serves the books CRUD routes and capability, and creates a book owned by its user, its timestamps in whole seconds as declared", async (t) => {
  const knex = await testKnex(t);
  await knex.schema.createTable("books", (table) => {
    table.increments("id");
    table.integer("user_id").notNullable();
    table.string("title").notNullable();
    table.string("author").notNullable();
    table.text("notes");
    table.string("created_at").notNullable();
    table.string("updated_at").notNullable();
  });
  const router = createRouter();
  const started = await startTestFeatures({
    knex,
    features: [CrudContractsProvider, BooksFeature],
    requires: { actions: "runtime.actions", books: "app.books" },
    inputs: { "runtime.http": { router } }
  });
  t.after(started.stop);

  // The one declaration owns the books table and serves every operation of its contract, on the app surface's user
  // routes, with no repository, service, action or route written by hand.
  assert.equal(bookCrud.resource, bookResource);
  assert.equal(started.capabilities.books.crud, bookCrud);
  assert.deepEqual(router.list().map(({ method, path }) => `${method} ${path}`), [
    "GET /api/books",
    "GET /api/books/:recordId",
    "POST /api/books",
    "PATCH /api/books/:recordId",
    "DELETE /api/books/:recordId"
  ]);
  assert.deepEqual(
    started.capabilities.actions.listDefinitions().map(({ id, permission }) => [id, permission.require]),
    ["list", "view", "create", "update", "delete"].map((operation) => [`crud.books.${operation}`, "authenticated"])
  );

  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-08T01:00:00.789Z") });
  // A signed-in request on a user route: the actor, and the user whose rows the route reaches.
  const context = { actor: { id: "7" }, visibilityContext: { visibility: "user", scopeOwnerId: "7", userId: "7" } };
  const book = await started.capabilities.books.repository.create({ title: "Kindred", author: "Octavia E. Butler" }, { context });
  assert.equal(book.title, "Kindred");
  assert.deepEqual(await knex("books").first("user_id", "created_at", "updated_at"), {
    user_id: 7,
    created_at: "2026-11-08 01:00:00.000",
    updated_at: "2026-11-08 01:00:00.000"
  });
});
