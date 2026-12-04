# Blueprint

JSKIT is a collection of reusable building blocks, patterns, and guidance for
creating AI-first web applications. It gives application teams consistent ways
to compose server capabilities, authenticated user and workspace experiences,
data-backed resources, integrations, assistants, payments, uploads, realtime
features, and responsive web interfaces without taking ownership away from the
application.

An assistant's conversations can be private to the person who started each one
or shared by everyone in a workspace, chosen by configuration over the same
stored conversations, so switching moves no data. In a shared conversation each
message shows who wrote it, everyone with it open sees new messages and
finished answers without reloading, and each answer runs with its own sender's
permissions. A message sent while an answer is being written stops it and is
answered with the whole conversation in view, so a correction refines the
question being answered; an application can choose instead that it waits.

Browser history can paginate user, assistant and system messages separately,
with reasoning and progress retained outside the message allowance. Internal
transcript consumers can continue reading whole stored turns.

Applications built from these blocks can also ship as iOS and Android apps from
the same screens. People sign in with their phone's own sheets and stay signed
in securely, receive notifications, buy through the app stores with exactly
what the web purchase grants, use the camera, photos and files, open the app's
links in the app, delete their account from inside the app, and get new screens
without a store release, which the app's own server publishes and can withdraw.
Checks warn developers when app code would work only in a browser.

The project also publishes developer tooling and documentation that explain how
to assemble, verify, migrate, and release those building blocks. Its public
documentation site is the primary browsable product surface; the packages and
command-line tools are consumed by other projects.

Release preparation selects only packages whose publishable contents changed,
plus necessary dependency and generated catalog/documentation consequences.
Unchanged packages retain their versions and repeated preparation retains suitable
unpublished versions. A dry run calculates the same plan without changing source.
Package publication checks npm before uploading, skips identical existing
releases and rejects changed content under an existing version. Retrying an
interrupted publication uses the same reviewed source and npm's current state.
