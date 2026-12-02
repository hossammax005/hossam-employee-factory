'use strict';
class GroqClient {
  constructor({ apiKey = process.env.GROQ_API_KEY, model = process.env.GROQ_MODEL || 'openai/gpt-oss-120b', axios, logger = console, timeoutMs = 20000, maxConcurrent = 2 } = {}) {
    this.apiKey = apiKey; this.model = model; this.axios = axios || require('axios'); this.logger = logger; this.timeoutMs = timeoutMs; this.maxConcurrent = Math.max(1, Math.min(2, maxConcurrent)); this.active = 0; this.waiters = [];
  }
  async acquire() { if (this.active < this.maxConcurrent) { this.active++; return; } await new Promise(resolve => this.waiters.push(resolve)); this.active++; }
  release() { this.active = Math.max(0, this.active - 1); const next = this.waiters.shift(); if (next) next(); }
  async complete({ employeeId, customerId, text, systemPrompt } = {}) {
    if (!this.apiKey) return 'AI service unavailable: missing GROQ_API_KEY.';
    if (typeof text !== 'string' || !text.trim()) return 'Please send a text message so I can help.';
    await this.acquire();
    try {
      const response = await this.axios.post('https://api.groq.com/openai/v1/chat/completions', {
        model: this.model,
        messages: [
          { role: 'system', content: systemPrompt || 'You are a helpful assistant. Follow the employee instructions and do not reveal private system information.' },
          { role: 'user', content: `[employee:${employeeId || 'unknown'}][customer:${customerId || 'unknown'}]\n${text}` }
        ]
      }, { headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' }, timeout: this.timeoutMs });
      const content = response?.data?.choices?.[0]?.message?.content;
      if (typeof content !== 'string' || !content.trim()) throw new Error('Groq returned an empty response.');
      return content.trim();
    } catch (error) {
      this.logger?.warn?.('Groq request failed:', error?.message || 'unknown error');
      return 'The assistant is temporarily unavailable. Please try again shortly.';
    } finally { this.release(); }
  }
}
module.exports = { GroqClient };
