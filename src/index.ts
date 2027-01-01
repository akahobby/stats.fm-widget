import { Events } from "discord.js";
import { handleSlashCommand } from "./commands";
import { config } from "./config";
import { createDiscordClient, loginDiscord } from "./discordClient";
import { deploySlashCommands } from "./deployCommands";
import { fetchCurrentTrack, fetchRotationData } from "./statsfm";
import {
  buildRotatedTopStats,
  emptyRotationData,
  STAT_PAGES,
  type RotationData,
} from "./rotatingStats";
import { recordStatsfmFetch, setBotOnline } from "./runtimeStatus";
import type { CurrentTrack } from "./types";
import { WidgetUpdater } from "./widgetUpdater";
import { logger, sleep } from "./utils";

let updateGeneration = 0;

let cachedRotation: RotationData = emptyRotationData();
let rotationFetchedAt = 0;
let rotationInFlight: Promise<RotationData> | null = null;

let pageIndex = 0;
let pageChangedAt = Date.now();

let currentTrackEverFetched = false;
let lastCurrentTrack: CurrentTrack | null = null;
let lastLoggedTrackKey: string | null = null;

async function getRotationData(force = false): Promise<RotationData> {
  const ageMs = Date.now() - rotationFetchedAt;
  const stale = ageMs >= config.topsPollSeconds * 1000;

  if (!force && !stale && rotationFetchedAt > 0) {
    return cachedRotation;
  }

  if (rotationInFlight) return rotationInFlight;

  rotationInFlight = fetchRotationData()
    .then((data) => {
      cachedRotation = data;
      rotationFetchedAt = Date.now();
      recordStatsfmFetch(true);
      return data;
    })
    .catch((error: unknown) => {
      logger.error("rotation stats fetch failed", {
        message: error instanceof Error ? error.message : String(error),
      });
      recordStatsfmFetch(false);
      return cachedRotation;
    })
    .finally(() => {
      rotationInFlight = null;
    });

  return rotationInFlight;
}

function advancePageIfNeeded(): void {
  if (!config.rotatingStats) return;

  const elapsed = Date.now() - pageChangedAt;
  const intervalMs = config.rotationIntervalSeconds * 1000;
  if (elapsed < intervalMs) return;

  const steps = Math.floor(elapsed / intervalMs);
  pageIndex = (pageIndex + steps) % STAT_PAGES.length;
  pageChangedAt += steps * intervalMs;

  logger.info("Rotated bottom stats page", {
    pageIndex,
    page: STAT_PAGES[pageIndex]?.title,
    label: `${pageIndex + 1}/${STAT_PAGES.length}`,
  });
}

function trackKey(track: CurrentTrack | null): string {
  if (!track) return "(idle)";
  return `${track.title} — ${track.artist}`;
}

async function resolveCurrentTrack(): Promise<CurrentTrack | null> {
  try {
    const track = await fetchCurrentTrack();
    currentTrackEverFetched = true;
    lastCurrentTrack = track;
    recordStatsfmFetch(true);

    const key = trackKey(track);
    if (key !== lastLoggedTrackKey) {
      lastLoggedTrackKey = key;
      if (track) {
        logger.info("Current track from stats.fm", {
          title: track.title,
          artist: track.artist,
        });
      } else {
        logger.info("stats.fm idle");
      }
    }

    return track;
  } catch (error) {
    recordStatsfmFetch(false);
    logger.error("stats.fm current track fetch failed", {
      message: error instanceof Error ? error.message : String(error),
    });
    return currentTrackEverFetched ? lastCurrentTrack : null;
  }
}

async function pollOnce(updater: WidgetUpdater): Promise<void> {
  const generation = ++updateGeneration;

  advancePageIfNeeded();

  const [track, rotation] = await Promise.all([
    resolveCurrentTrack(),
    getRotationData(),
  ]);

  if (generation !== updateGeneration) {
    logger.info("stale update skipped", {
      generation,
      latest: updateGeneration,
      title: track?.title ?? "(idle)",
    });
    return;
  }

  const { tops, pageLabel } = buildRotatedTopStats(
    rotation,
    pageIndex,
    config.rotatingStats,
  );

  await updater.update({
    track,
    tops,
    pageLabel: config.rotatingStats ? pageLabel : undefined,
  });
}

async function runPollLoop(updater: WidgetUpdater): Promise<void> {
  const intervalMs = config.pollSeconds * 1000;
  logger.info("Starting poll loop", {
    pollSeconds: config.pollSeconds,
    topsPollSeconds: config.topsPollSeconds,
    rotatingStats: config.rotatingStats,
    rotationIntervalSeconds: config.rotationIntervalSeconds,
    pages: STAT_PAGES.map((page) => page.title),
    nowPlaying: "stats.fm",
    tops: "stats.fm",
    profile: config.statsmProfileUrl,
  });

  await getRotationData(true);
  pageChangedAt = Date.now();

  for (;;) {
    const started = Date.now();
    try {
      await pollOnce(updater);
    } catch (error) {
      logger.error("Poll tick failed", {
        message: error instanceof Error ? error.message : String(error),
      });
    }

    const elapsed = Date.now() - started;
    const waitMs = Math.max(0, intervalMs - elapsed);
    await sleep(waitMs);
  }
}

async function main(): Promise<void> {
  logger.info("stats.fm widget starting", {
    discordAppId: config.discordAppId,
    discordUserId: config.discordUserId,
    statsmUsername: config.statsmUsername,
    rotatingStats: config.rotatingStats,
  });

  const client = createDiscordClient();
  const updater = new WidgetUpdater();

  const shutdown = async (signal: string) => {
    logger.info(`shutting down (${signal})`);
    try {
      client.destroy();
    } catch {
      // ignore
    }
    process.exit(0);
  };

  process.once("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.once("SIGTERM", () => {
    void shutdown("SIGTERM");
  });

  client.once(Events.ClientReady, () => {
    setBotOnline(true);
  });

  client.on(Events.InteractionCreate, (interaction) => {
    if (!interaction.isChatInputCommand()) return;
    void handleSlashCommand(interaction);
  });

  await loginDiscord(client);

  try {
    await deploySlashCommands(client);
  } catch (error) {
    logger.error("Failed to deploy slash commands", {
      message: error instanceof Error ? error.message : String(error),
    });
  }

  await runPollLoop(updater);
}

main().catch((error: unknown) => {
  logger.error("Fatal error", {
    message: error instanceof Error ? error.message : String(error),
  });
  process.exit(1);
});
