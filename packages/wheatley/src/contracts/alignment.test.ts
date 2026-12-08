// The SDK cannot depend on the private protocol package, so both define the shared command and delivery
// vocabulary. These type assertions fail `pnpm typecheck` if the two drift apart.
import type {
  CommandName as ProtocolCommandName,
  DeliveryKind as ProtocolDeliveryKind,
} from "@wheatley-ai/protocol";
import { CommandNameSchema } from "@wheatley-ai/protocol";
import type {
  CommandName as SdkCommandName,
  DeliveryKind as SdkDeliveryKind,
} from "@wheatley-ai/sdk";
import { BUILTIN_COMMANDS } from "@wheatley-ai/sdk";
import { describe, expect, expectTypeOf, it } from "vitest";

describe("protocol and SDK vocabulary", () => {
  it("uses the same command and delivery types", () => {
    expectTypeOf<ProtocolCommandName>().toEqualTypeOf<SdkCommandName>();
    expectTypeOf<ProtocolDeliveryKind>().toEqualTypeOf<SdkDeliveryKind>();
  });

  it("lists the same built-in commands", () => {
    const names: ProtocolCommandName[] = BUILTIN_COMMANDS.map(
      (command) => command.name
    );

    const protocolNames = new Set(
      CommandNameSchema.anyOf.map((schema) => schema.const)
    );

    expect(new Set(names)).toStrictEqual(protocolNames);
    expect(names).toHaveLength(protocolNames.size);
  });
});
