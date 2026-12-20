import { test } from "@playwright/test";

export function fixturePort(kind = "local") {
  return test.info().project.metadata.fixturePorts[kind];
}
