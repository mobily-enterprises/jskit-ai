import { defineCrudFeature } from "@jskit-ai/crud-core/server/defineCrudFeature";
import { userCrud } from "../shared/userCrud.js";

// users-core owns the users table; this feature serves the administration
// CRUD contract through its owner's repository. It lists every user's email,
// so each action names the permission an administrator holds: a signed-in
// person without it is refused (403) before any user is read.
const UsersFeature = defineCrudFeature({
  crud: userCrud,
  ownerRepository: "users.profiles",
  id: "app.users",
  capability: "app.users",
  surface: "home",
  relativePath: "/users",
  permissions: {
    list: "crud.users.list",
    view: "crud.users.view"
  }
});

export { UsersFeature };
