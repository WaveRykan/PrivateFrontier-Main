// Buttons and menus on TokenBlox announcements (custom ids starting with "tbx:"). The bot
// answers privately (ephemeral) with whatever the website returns: the website checks the
// player by the Discord user id that Discord itself attached to the interaction. Usernames
// are never used. Custom ids carry the item id, so buttons keep working after a restart.
const EPHEMERAL = 64; // MessageFlags.Ephemeral

const TROUBLE = {
  embeds: [{ title: '⚠️ Temporary server error', description: 'TokenBlox could not handle that right now. Please try again in a moment.', color: 0xe5484d }],
  components: []
};

function isTbx(interaction) {
  const id = String(interaction?.customId || '');
  return id.startsWith('tbx:') && Boolean(interaction.isButton?.() || interaction.isStringSelectMenu?.());
}

function createInteractions({ api, log = console }) {
  async function handle(interaction) {
    // Discord gives 3 seconds to answer; deferring first leaves time for the website call.
    try { await interaction.deferReply({ flags: EPHEMERAL }); } catch (err) { log.error('[discord buttons] defer failed', err?.message || err); return; }
    let reply = TROUBLE;
    try {
      const out = await api.request('/api/bot/discord/interact', {
        method: 'POST',
        body: JSON.stringify({ discordId: interaction.user?.id, guildId: interaction.guildId, channelId: interaction.channelId, customId: interaction.customId, values: interaction.values || [] })
      });
      if (out && out.reply) reply = out.reply;
    } catch (err) {
      log.error('[discord buttons]', interaction.customId, err?.message || err);
    }
    await interaction.editReply({ embeds: reply.embeds || [], components: reply.components || [] }).catch((err) => log.error('[discord buttons] reply failed', err?.message || err));
  }
  return { isTbx, handle };
}

module.exports = { createInteractions, isTbx, TROUBLE, EPHEMERAL };
