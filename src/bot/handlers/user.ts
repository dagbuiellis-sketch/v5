import { Telegraf } from 'telegraf';
import * as db from '../database';
import { getAdminId } from '../client';

export function registerUserHandlers(bot: Telegraf<any>) {
  // Favorites Menu
  bot.action('nav:favorites', async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    const userId = ctx.from.id;
    const favorites = db.getFavorites(userId);

    if (favorites.length === 0) {
      return ctx.editMessageText(
        '🤡 <b>Your Favorites</b>\n\n' +
        'You haven\'t added any favorites yet. Use the 🤡 button on any movie or series to save it here!',
        { 
          parse_mode: 'HTML',
          reply_markup: {
            inline_keyboard: [[{ text: '🤡 Back to Menu', callback_data: 'nav:start' }]]
          }
        }
      ).catch(() => ctx.reply('🤡 Your Favorites is empty.'));
    }

    const buttons: any[][] = favorites.map(f => {
      const ref = db.encodeMediaRef(f.category, f.title);
      const displayTitle = db.cleanTitle(f.title);
      return [{
        text: `🤡 ${displayTitle.toUpperCase()}`,
        url: `https://t.me/${bot.botInfo?.username}?start=${ref}`
      }];
    });

    buttons.push([{ text: '🤡 Back to Menu', callback_data: 'nav:start' }]);

    await ctx.editMessageText('🤡 <b>Your Favorite Content</b>', {
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: buttons }
    }).catch(() => {});
  });

  // Toggle Favorite Action
  bot.action(/^fav:(.+)$/, async (ctx) => {
    const payload = ctx.match[1];
    try {
      const resolved = db.resolveMediaRef(payload);
      if (!resolved) return ctx.answerCbQuery('Invalid Data');

      const { category, title } = resolved;
      const isAdded = db.toggleFavorite(ctx.from.id, title, category);
      await ctx.answerCbQuery(isAdded ? '🤡 Added to Favorites' : '🤡 Removed from Favorites');

      const message = ctx.callbackQuery.message as any;
      if (!message || !message.reply_markup) return;

      const keyboard = message.reply_markup.inline_keyboard;
      const callbackData = (ctx.callbackQuery as any).data;

      const newKeyboard = keyboard.map((row: any[]) => row.map((btn: any) => {
        if (btn.callback_data === callbackData) {
          return { ...btn, text: isAdded ? '🤡 Unfavorite' : '🤡 Favorite' };
        }
        return btn;
      }));

      await ctx.editMessageReplyMarkup({ inline_keyboard: newKeyboard }).catch(() => {});
    } catch {
      await ctx.answerCbQuery('Error toggling favorite');
    }
  });

  // Toggle Like Action
  bot.action(/^like:(.+)$/, async (ctx) => {
    const payload = ctx.match[1];
    try {
      const resolved = db.resolveMediaRef(payload);
      if (!resolved) return ctx.answerCbQuery('Invalid Data');

      const { category, title } = resolved;
      const isLiked = db.toggleLike(ctx.from.id, title, category);
      const newCount = db.getLikeCount(title, category);
      await ctx.answerCbQuery(isLiked ? '🤡 Liked!' : '💔 Unliked');

      const message = ctx.callbackQuery.message as any;
      if (!message || !message.reply_markup) return;

      const keyboard = message.reply_markup.inline_keyboard;
      const callbackData = (ctx.callbackQuery as any).data;

      const newKeyboard = keyboard.map((row: any[]) => row.map((btn: any) => {
        if (btn.callback_data === callbackData) {
          return { ...btn, text: `🤡 ${newCount}` };
        }
        return btn;
      }));

      await ctx.editMessageReplyMarkup({ inline_keyboard: newKeyboard }).catch(() => {});
    } catch {
      await ctx.answerCbQuery('Error liking message');
    }
  });

  // Report Broken Media Action
  bot.action(/^rpt:(.+)$/, async (ctx) => {
    const payload = ctx.match[1];
    try {
      const resolved = db.resolveMediaRef(payload);
      if (!resolved) return ctx.answerCbQuery('Invalid Data');

      const { category, title } = resolved;
      const shortRef = db.encodeMediaRef(category, title);

      db.reportMedia(ctx.from.id, title, category);
      const reportCount = db.getReportCount(title, category);

      await ctx.answerCbQuery('🚩 Reported. Thanks!');

      const adminId = getAdminId();
      if (adminId) {
        const alertMsg =
          `🚩 <b>Report: ${db.cleanTitle(title)}</b> (${category})\n` +
          `Reports: ${reportCount} | By: ${ctx.from.first_name}${ctx.from.username ? ` (@${ctx.from.username})` : ''}`;

        await ctx.telegram.sendMessage(adminId, alertMsg, {
          parse_mode: 'HTML',
          reply_markup: {
            inline_keyboard: [
              [
                { text: '🗂 Manage Files', callback_data: `adm_lib:${shortRef}` },
                { text: '🗑️ Delete All', callback_data: `adm_del_conf:${shortRef}` }
              ]
            ]
          }
        }).catch(() => {});
      }
    } catch {
      await ctx.answerCbQuery('Error reporting content');
    }
  });

  // Request Command
  bot.command('request', async (ctx) => {
    const query = ctx.payload;
    if (!query) {
      return ctx.reply('🤡 <b>How to Request:</b>\n\nUse /request followed by the movie or series title.\nExample: <code>/request Spider-Man</code>', { parse_mode: 'HTML' });
    }
    
    db.saveRequest(ctx.from.id, query);
    ctx.reply(`🤡 <b>Request Received!</b>\n\nWe have added "<b>${query}</b>" to our tracking list. Our team will notify everyone once it's available.`, { parse_mode: 'HTML' });
  });

  // Profile Menu
  bot.action('nav:profile', async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    const userId = ctx.from.id;
    const favorites = db.getFavorites(userId).length;
    
    const profileMsg = 
      `🤡 <b>Your Vinehill Profile</b>\n\n` +
      `🤡 ID: <code>${userId}</code>\n` +
      `🤡 Favorites: <b>${favorites}</b>\n` +
      `🤡 Joined: <i>${ctx.from.username || 'Anonymous'}</i>\n\n` +
      `Keep searching and liking to help us improve the library!`;

    await ctx.editMessageText(profileMsg, {
      parse_mode: 'HTML',
      reply_markup: {
        inline_keyboard: [[{ text: '🤡 Back to Menu', callback_data: 'nav:start' }]]
      }
    }).catch(() => {});
  });
}
