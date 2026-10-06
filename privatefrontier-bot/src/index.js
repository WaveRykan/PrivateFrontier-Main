'use strict';

require('dotenv').config();

const {
  ActivityType,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  Client,
  EmbedBuilder,
  GatewayIntentBits,
  PermissionFlagsBits,
  REST,
  Routes,
  SlashCommandBuilder
} = require('discord.js');

const TOKEN = process.env.DISCORD_TOKEN;
const CLIENT_ID = process.env.DISCORD_CLIENT_ID;
const GUILD_ID = process.env.DISCORD_GUILD_ID || '';
const WEBSITE_URL = (process.env.PRIVATEFRONTIER_URL || 'http://localhost:3000').replace(/\/$/, '');
const API_URL = (process.env.PRIVATEFRONTIER_API_URL || WEBSITE_URL).replace(/\/$/, '');
const BOT_API_KEY = process.env.BOT_API_KEY || '';

if (!TOKEN || !CLIENT_ID) {
  console.error('Missing DISCORD_TOKEN or DISCORD_CLIENT_ID. Copy .env.example to .env and fill them in.');
  process.exit(1);
}

const COLORS = {
  red: 0xed334b,
  navy: 0x102445,
  green: 0x46d98b,
  yellow: 0xf2c75c
};

function money(cents = 0) {
  return `$${(Number(cents || 0) / 100).toFixed(2)}`;
}

function embed(title, description = '', color = COLORS.red) {
  return new EmbedBuilder()
    .setColor(color)
    .setTitle(title)
    .setDescription(description)
    .setFooter({ text: 'PrivateFrontier • Private competitive hub' })
    .setTimestamp();
}

function errorEmbed(message) {
  return embed('Could not complete that', message, COLORS.red);
}

function websiteButton(url = WEBSITE_URL, label = 'Open PrivateFrontier') {
  if (!/^https?:\/\//i.test(url)) return null;
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setLabel(label)
      .setStyle(ButtonStyle.Link)
      .setURL(url)
  );
}

class PlatformApi {
  get enabled() {
    return Boolean(API_URL && BOT_API_KEY);
  }

  async request(path, options = {}) {
    if (!this.enabled) {
      const err = new Error('Website integration is not connected yet.');
      err.code = 'API_NOT_CONFIGURED';
      throw err;
    }

    const response = await fetch(API_URL + path, {
      ...options,
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${BOT_API_KEY}`,
        ...(options.headers || {})
      }
    });

    const raw = await response.text();
    let body = {};
    if (raw) {
      try { body = JSON.parse(raw); }
      catch { body = { message: raw }; }
    }

    if (!response.ok) {
      const err = new Error(body.message || `Website API error ${response.status}`);
      err.status = response.status;
      throw err;
    }

    return body;
  }

  link(discordId, code) {
    return this.request('/api/bot/link', {
      method: 'POST',
      body: JSON.stringify({ discordId, code })
    });
  }

  unlink(discordId) {
    return this.request('/api/bot/unlink', {
      method: 'POST',
      body: JSON.stringify({ discordId })
    });
  }

  profile(discordId, username = '') {
    const q = new URLSearchParams();
    if (discordId) q.set('discordId', discordId);
    if (username) q.set('username', username);
    return this.request(`/api/bot/profile?${q.toString()}`);
  }

  me(discordId) {
    return this.request(`/api/bot/me?discordId=${encodeURIComponent(discordId)}`);
  }

  leaderboard(metric) {
    return this.request(`/api/bot/leaderboard?metric=${encodeURIComponent(metric)}`);
  }

  matches(mode, region) {
    const q = new URLSearchParams();
    if (mode) q.set('mode', mode);
    if (region) q.set('region', region);
    return this.request(`/api/bot/matches?${q.toString()}`);
  }

  match(id) {
    return this.request(`/api/bot/matches/${encodeURIComponent(id)}`);
  }

  tournaments() {
    return this.request('/api/bot/tournaments');
  }
}

const api = new PlatformApi();

const builders = [
  new SlashCommandBuilder()
    .setName('help')
    .setDescription('Show PrivateFrontier bot commands'),

  new SlashCommandBuilder()
    .setName('status')
    .setDescription('Check the PrivateFrontier bot status'),

  new SlashCommandBuilder()
    .setName('website')
    .setDescription('Open PrivateFrontier'),

  new SlashCommandBuilder()
    .setName('link')
    .setDescription('Link Discord to your PrivateFrontier account')
    .addStringOption(o =>
      o.setName('code').setDescription('One-time website link code').setRequired(true)
    ),

  new SlashCommandBuilder()
    .setName('unlink')
    .setDescription('Unlink Discord from PrivateFrontier'),

  new SlashCommandBuilder()
    .setName('profile')
    .setDescription('Inspect a PrivateFrontier player')
    .addStringOption(o =>
      o.setName('username').setDescription('Leave blank to inspect yourself').setRequired(false)
    ),

  new SlashCommandBuilder()
    .setName('balance')
    .setDescription('View your PrivateFrontier balance'),

  new SlashCommandBuilder()
    .setName('leaderboard')
    .setDescription('View a PrivateFrontier leaderboard')
    .addStringOption(o =>
      o.setName('category')
        .setDescription('Leaderboard category')
        .setRequired(false)
        .addChoices(
          { name: 'Most earned', value: 'earned' },
          { name: 'Most profit', value: 'profit' },
          { name: 'Most wins', value: 'wins' }
        )
    ),

  new SlashCommandBuilder()
    .setName('matches')
    .setDescription('Browse open PrivateFrontier matches')
    .addStringOption(o =>
      o.setName('mode')
        .setDescription('Match mode')
        .setRequired(false)
        .addChoices(
          { name: '1v1', value: '1v1' },
          { name: '2v2', value: '2v2' }
        )
    )
    .addStringOption(o =>
      o.setName('region')
        .setDescription('Region')
        .setRequired(false)
        .addChoices(
          { name: 'EU', value: 'EU' },
          { name: 'NA', value: 'NA' },
          { name: 'ME', value: 'ME' }
        )
    ),

  new SlashCommandBuilder()
    .setName('match')
    .setDescription('Inspect a match')
    .addStringOption(o =>
      o.setName('id').setDescription('PrivateFrontier match ID').setRequired(true)
    ),

  new SlashCommandBuilder()
    .setName('tournaments')
    .setDescription('View current PrivateFrontier tournaments'),

  new SlashCommandBuilder()
    .setName('announce')
    .setDescription('Post a PrivateFrontier announcement')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addStringOption(o =>
      o.setName('title').setDescription('Announcement title').setRequired(true)
    )
    .addStringOption(o =>
      o.setName('message').setDescription('Announcement message').setRequired(true)
    )
];

const commands = builders.map(x => x.toJSON());

async function platformReply(interaction, fn) {
  try {
    return await fn();
  } catch (err) {
    if (err.code === 'API_NOT_CONFIGURED') {
      await interaction.editReply({
        embeds: [embed(
          'Website connection comes next',
          'The Discord bot is running, but account, match and leaderboard commands still need the PrivateFrontier website API. We will connect that when website development resumes.',
          COLORS.navy
        )]
      });
      return null;
    }

    await interaction.editReply({ embeds: [errorEmbed(err.message || 'Unknown error')] });
    return null;
  }
}

function profileEmbed(p) {
  const wins = Number(p.wins || 0);
  const losses = Number(p.losses || 0);
  const total = wins + losses;
  const winRate = total ? Math.round((wins / total) * 100) : 0;

  return embed(`@${p.username || 'Unknown'}`, p.tagline || 'PrivateFrontier competitor')
    .addFields(
      { name: 'Record', value: `${wins}W · ${losses}L`, inline: true },
      { name: 'Win rate', value: `${winRate}%`, inline: true },
      { name: 'Streak', value: String(p.streak || 0), inline: true },
      { name: 'Earned', value: money(p.earnedCents), inline: true },
      { name: 'Profit', value: money(p.profitCents), inline: true },
      { name: 'Rank', value: p.rank ? `#${p.rank}` : 'Unranked', inline: true }
    );
}

function matchEmbed(m) {
  const creator = m.creator?.username ? `@${m.creator.username}` : 'Unknown';
  const joiner = m.joiner?.username ? `@${m.joiner.username}` : 'Open seat';

  return embed(`${m.mode || 'Match'} • ${m.region || 'Region'}`, `${creator} **vs** ${joiner}`)
    .addFields(
      { name: 'Status', value: String(m.status || 'unknown').toUpperCase(), inline: true },
      { name: 'Entry', value: money(m.entryCents), inline: true },
      { name: 'Winner receives', value: money(m.prizeCents || m.projectedPrizeCents), inline: true }
    );
}

const client = new Client({
  intents: [GatewayIntentBits.Guilds]
});

client.once('ready', () => {
  console.log(`PrivateFrontier bot logged in as ${client.user.tag}`);
  client.user.setPresence({
    activities: [{ name: 'PrivateFrontier matches', type: ActivityType.Competing }],
    status: 'online'
  });
});

client.on('interactionCreate', async interaction => {
  if (!interaction.isChatInputCommand()) return;

  try {
    if (interaction.commandName === 'help') {
      const e = embed(
        'PrivateFrontier Bot',
        'PrivateFrontier inside Discord — profiles, matches, tournaments and platform information.'
      ).addFields(
        { name: 'Account', value: '`/link` `/unlink` `/profile` `/balance`' },
        { name: 'Competition', value: '`/matches` `/match` `/leaderboard` `/tournaments`' },
        { name: 'Platform', value: '`/website` `/status`' }
      );
      const row = websiteButton();
      return interaction.reply({ embeds: [e], components: row ? [row] : [], ephemeral: true });
    }

    if (interaction.commandName === 'status') {
      return interaction.reply({
        embeds: [embed('PrivateFrontier Bot Online', `Gateway latency: **${Math.max(0, Math.round(client.ws.ping))} ms**`, COLORS.green)],
        ephemeral: true
      });
    }

    if (interaction.commandName === 'website') {
      const row = websiteButton();
      return interaction.reply({
        embeds: [embed('PrivateFrontier', 'Open the private competitive platform.')],
        components: row ? [row] : [],
        ephemeral: true
      });
    }

    if (interaction.commandName === 'announce') {
      const title = interaction.options.getString('title', true);
      const message = interaction.options.getString('message', true);
      await interaction.reply({ content: 'Announcement posted.', ephemeral: true });
      return interaction.channel?.send({ embeds: [embed(title, message)] });
    }

    await interaction.deferReply({ ephemeral: true });

    if (interaction.commandName === 'link') {
      const code = interaction.options.getString('code', true).trim();
      const result = await platformReply(interaction, () => api.link(interaction.user.id, code));
      if (!result) return;
      return interaction.editReply({
        embeds: [embed('Account linked', `Connected to **@${result.username || 'your PrivateFrontier account'}**.`, COLORS.green)]
      });
    }

    if (interaction.commandName === 'unlink') {
      const result = await platformReply(interaction, () => api.unlink(interaction.user.id));
      if (!result) return;
      return interaction.editReply({
        embeds: [embed('Account unlinked', 'Your Discord is no longer connected.', COLORS.green)]
      });
    }

    if (interaction.commandName === 'profile') {
      const username = interaction.options.getString('username') || '';
      const result = await platformReply(
        interaction,
        () => api.profile(username ? '' : interaction.user.id, username)
      );
      if (!result) return;
      const profileUrl = result.profileUrl
        ? new URL(result.profileUrl, WEBSITE_URL).toString()
        : WEBSITE_URL;
      const row = websiteButton(profileUrl, 'Open profile');
      return interaction.editReply({
        embeds: [profileEmbed(result)],
        components: row ? [row] : []
      });
    }

    if (interaction.commandName === 'balance') {
      const result = await platformReply(interaction, () => api.me(interaction.user.id));
      if (!result) return;
      return interaction.editReply({
        embeds: [embed('Your balance', `**${money(result.balanceCents)}**\n\n@${result.username}`)]
      });
    }

    if (interaction.commandName === 'leaderboard') {
      const category = interaction.options.getString('category') || 'earned';
      const result = await platformReply(interaction, () => api.leaderboard(category));
      if (!result) return;

      const rows = Array.isArray(result.players) ? result.players.slice(0, 10) : [];
      const text = rows.length ? rows.map((p, i) => {
        const value = category === 'wins'
          ? `${p.wins || 0} wins`
          : money(category === 'profit' ? p.profitCents : p.earnedCents);
        return `**${i + 1}.** @${p.username} — **${value}**`;
      }).join('\n') : 'No ranked players yet.';

      return interaction.editReply({
        embeds: [embed('PrivateFrontier Leaderboard', text)]
      });
    }

    if (interaction.commandName === 'matches') {
      const mode = interaction.options.getString('mode') || '';
      const region = interaction.options.getString('region') || '';
      const result = await platformReply(interaction, () => api.matches(mode, region));
      if (!result) return;

      const matches = Array.isArray(result.matches) ? result.matches.slice(0, 8) : [];
      const text = matches.length ? matches.map(m => {
        const creator = m.creator?.username ? `@${m.creator.username}` : 'Unknown';
        return `**${m.mode} · ${m.region}** — ${money(m.entryCents)} entry — ${creator}\n\`${m.id}\``;
      }).join('\n\n') : 'No open matches fit those filters.';

      const row = websiteButton(`${WEBSITE_URL}/matches`, 'Browse matches');
      return interaction.editReply({
        embeds: [embed('Open Matches', text)],
        components: row ? [row] : []
      });
    }

    if (interaction.commandName === 'match') {
      const id = interaction.options.getString('id', true);
      const result = await platformReply(interaction, () => api.match(id));
      if (!result) return;
      const row = websiteButton(`${WEBSITE_URL}/matches/${encodeURIComponent(id)}`, 'Open match');
      return interaction.editReply({
        embeds: [matchEmbed(result)],
        components: row ? [row] : []
      });
    }

    if (interaction.commandName === 'tournaments') {
      const result = await platformReply(interaction, () => api.tournaments());
      if (!result) return;

      const tournaments = Array.isArray(result.tournaments) ? result.tournaments.slice(0, 8) : [];
      const text = tournaments.length ? tournaments.map(t =>
        `**${t.title}**\n${t.mode} · ${t.region} · ${t.joined || 0}/${t.maxPlayers || '?'} joined · ${money(t.prizeCents)} prize`
      ).join('\n\n') : 'No tournaments are currently listed.';

      const row = websiteButton(`${WEBSITE_URL}/tournaments`, 'View tournaments');
      return interaction.editReply({
        embeds: [embed('Tournaments', text)],
        components: row ? [row] : []
      });
    }
  } catch (err) {
    console.error(err);
    const payload = { content: 'Something went wrong while running that command.', ephemeral: true };
    if (interaction.deferred || interaction.replied) {
      await interaction.editReply(payload).catch(() => {});
    } else {
      await interaction.reply(payload).catch(() => {});
    }
  }
});

async function registerCommands() {
  const rest = new REST({ version: '10' }).setToken(TOKEN);

  if (GUILD_ID) {
    await rest.put(Routes.applicationGuildCommands(CLIENT_ID, GUILD_ID), { body: commands });
    console.log(`Registered ${commands.length} commands in test server ${GUILD_ID}.`);
  } else {
    await rest.put(Routes.applicationCommands(CLIENT_ID), { body: commands });
    console.log(`Registered ${commands.length} global commands.`);
  }
}

(async () => {
  await registerCommands();
  await client.login(TOKEN);
})().catch(err => {
  console.error(err);
  process.exit(1);
});
