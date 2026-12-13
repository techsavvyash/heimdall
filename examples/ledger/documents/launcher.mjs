import { DemoError, launch } from "./commands.mjs";
import { withDemoDatabase } from "./database.mjs";

try {
  await launch(withDemoDatabase);
} catch (error) {
  console.error(
    error instanceof DemoError ? error.message : "Documents command could not complete.",
  );
  process.exitCode = 1;
}
