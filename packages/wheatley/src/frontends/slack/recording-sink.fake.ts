import type {
  FrontendSink,
  InboundCommand,
  InboundMessage,
} from "@wheatley-ai/sdk";
import { BUILTIN_COMMANDS } from "@wheatley-ai/sdk";

/** A `FrontendSink` that records every call. */
export class RecordingSink implements FrontendSink {
  readonly commands = BUILTIN_COMMANDS;
  readonly messages: InboundMessage[] = [];
  readonly commandCalls: InboundCommand[] = [];

  readonly send = async (message: InboundMessage): Promise<void> => {
    await Promise.resolve();
    this.messages.push(message);
  };

  readonly command = async (command: InboundCommand): Promise<void> => {
    await Promise.resolve();
    this.commandCalls.push(command);
  };
}
