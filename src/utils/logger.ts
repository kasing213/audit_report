// Telegram API URLs carry the bot token (/bot<id>:<secret>/method). Telegraf
// redacts it in error.message only; the stack can still hold it.
export function redactBotToken(text: string): string {
  return text.replace(/\/(bot|user)(\d+):[^/\s]+/g, '/$1$2:[REDACTED]');
}

export class Logger {
  private static formatMessage(level: string, message: string): string {
    const timestamp = new Date().toISOString();
    return `[${timestamp}] [${level}] ${message}`;
  }

  static info(message: string): void {
    console.log(this.formatMessage('INFO', message));
  }

  static error(message: string, error?: Error): void {
    console.error(this.formatMessage('ERROR', redactBotToken(message)));
    if (error) {
      console.error(redactBotToken(error.stack ?? error.message));
    }
  }

  static warn(message: string): void {
    console.warn(this.formatMessage('WARN', message));
  }

  static debug(message: string): void {
    if (process.env.NODE_ENV === 'development') {
      console.debug(this.formatMessage('DEBUG', message));
    }
  }
}