import { Client, Events, GatewayIntentBits } from "discord.js";
import { config } from "./config";
import { logger } from "./utils";

export function createDiscordClient(): Client {
  const client = new Client({
    intents: [GatewayIntentBits.Guilds],
  });

  client.once(Events.ClientReady, (readyClient) => {
    logger.info("Discord bot is online", {
      tag: readyClient.user.tag,
      id: readyClient.user.id,
      guilds: readyClient.guilds.cache.size,
    });

    if (readyClient.guilds.cache.size === 0 && !config.commandsGlobal) {
      logger.warn(
        "Bot is in 0 servers. Invite it or set COMMANDS_GUILD_ID / COMMANDS_GLOBAL for slash commands.",
      );
    }
  });

  client.on(Events.Error, (error) => {
    logger.error("Discord client error", { message: error.message });
  });

  client.on(Events.Warn, (message) => {
    logger.warn("Discord client warning", { message });
  });

  return client;
}

export async function loginDiscord(client: Client): Promise<void> {
  logger.info("Logging into Discord");
  await client.login(config.discordBotToken);
}
