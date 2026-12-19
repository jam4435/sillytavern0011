import { describe, expect, it } from 'vitest';
import { sanitizeDisplayHtml, scopeStyleCss } from './htmlSanitizer';
import { BATTLE_CHECK_REPLACEMENT_TEMPLATE } from './settingsManager';

describe('htmlSanitizer', () => {
  it('移除 script/iframe/svg 与 on* 事件属性及 javascript 协议', () => {
    const dirty = [
      '<div onclick="alert(1)" data-wuxia-automation="fake">正文</div>',
      '<script>window.hacked = true</script>',
      '<iframe src="https://evil.example"></iframe>',
      '<svg onload="alert(2)"><circle /></svg>',
      '<img src="https://ok.example/a.png" onerror="alert(3)" alt="图">',
      '<img src="data:image/svg+xml;base64,PHN2Zz4=" alt="bad">',
      '<a href="javascript:alert(4)">点我</a>',
      '<a href="https://example.com" target="_blank">安全链接</a>',
    ].join('');

    const clean = sanitizeDisplayHtml(dirty);
    expect(clean).not.toContain('<script');
    expect(clean).not.toContain('<iframe');
    expect(clean).not.toContain('<svg');
    expect(clean).not.toContain('onclick');
    expect(clean).not.toContain('onerror');
    expect(clean).not.toContain('onload');
    expect(clean).not.toContain('javascript:');
    expect(clean).not.toContain('data:image/svg+xml');
    expect(clean).not.toContain('data-wuxia-automation');
    expect(clean).toContain('正文');
    expect(clean).toContain('https://ok.example/a.png');
    expect(clean).toContain('rel="noopener noreferrer"');
  });

  it('保留战斗判定美化卡片结构和安全内联样式', () => {
    const battleHtml = BATTLE_CHECK_REPLACEMENT_TEMPLATE
      .replace('$1', '郭靖')
      .replace('$2', '欧阳克')
      .replace('$3', '45+10')
      .replace('$4', '55')
      .replace('$5', '先手大胜')
      .replace('$6', '掌风激荡');
    const clean = sanitizeDisplayHtml(battleHtml);
    expect(clean).toContain('wuxia-battle-card');
    expect(clean).toContain('<details class="wuxia-battle-details">');
    expect(clean).toContain('<summary>');
    expect(clean).toContain('margin-top:4px');
    expect(clean).toContain('掌风激荡');
  });

  it('将 style 规则隔离到 .maintext-html 内并剔除危险指令与 fixed 定位', () => {
    const css = `
      @import url("https://evil.example/a.css");
      body { background: red; position: fixed; }
      :root { --x: 1; }
      .card, p { color: #333; background: url(javascript:alert(1)); }
      @media (max-width: 600px) { .card { padding: 8px; } }
    `;
    const scoped = scopeStyleCss(css);
    expect(scoped).not.toContain('@import');
    expect(scoped).not.toContain('javascript:');
    expect(scoped).not.toContain('position: fixed');
    expect(scoped).toContain('.maintext-html {');
    expect(scoped).toContain('.maintext-html .card, .maintext-html p');
    expect(scoped).toContain('@media (max-width: 600px)');
  });

  it('未知非危险自定义标签保留内部正文文本不丢失', () => {
    const clean = sanitizeDisplayHtml('<心法>九阴真经总纲</心法>');
    expect(clean).toContain('九阴真经总纲');
  });
});
