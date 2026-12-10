  // =========================================================================
  // 10. Markdown, inline formatting and code highlighting
  // =========================================================================

  function renderMarkdownInto(container, source) {
    container.replaceChildren(markdownFragment(source));
  }

  function markdownFragment(source) {
    const fragment = document.createDocumentFragment();
    const lines = String(source ?? '').replace(/\r\n?/g, '\n').split('\n');
    let index = 0;

    while (index < lines.length) {
      const line = lines[index];
      if (/^\s*$/.test(line)) {
        index += 1;
        continue;
      }

      const fence = line.match(/^\s{0,3}(`{3,}|~{3,})[ \t]*([A-Za-z0-9_+.-]*)/);
      if (fence) {
        const marker = fence[1][0];
        const minimum = fence[1].length;
        const language = (fence[2] || '').toLowerCase();
        const close = new RegExp(`^\\s{0,3}${escapeRegExp(marker)}{${minimum},}\\s*$`);
        const code = [];
        index += 1;
        while (index < lines.length && !close.test(lines[index])) {
          code.push(lines[index]);
          index += 1;
        }
        if (index < lines.length) index += 1;
        fragment.append(createCodeBlock(code.join('\n'), language));
        continue;
      }

      const heading = line.match(/^(#{1,6})\s+(.*?)\s*$/);
      if (heading) {
        const level = heading[1].length;
        const element = h(`h${level}`);
        element.append(renderInline(heading[2].replace(/\s+#+\s*$/, '')));
        fragment.append(element);
        index += 1;
        continue;
      }

      if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
        fragment.append(h('hr'));
        index += 1;
        continue;
      }

      if (/^\s{0,3}>/.test(line)) {
        const quote = [];
        while (index < lines.length && /^\s{0,3}>/.test(lines[index])) {
          quote.push(lines[index].replace(/^\s{0,3}>\s?/, ''));
          index += 1;
        }
        const block = h('blockquote');
        block.append(markdownFragment(quote.join('\n')));
        fragment.append(block);
        continue;
      }

      const listMatch = line.match(/^(\s{0,3})([-+*]|\d{1,9}[.)])\s+(.*)$/);
      if (listMatch) {
        const ordered = /\d/.test(listMatch[2]);
        const list = h(ordered ? 'ol' : 'ul');
        while (index < lines.length) {
          const match = lines[index].match(/^(\s{0,3})([-+*]|\d{1,9}[.)])\s+(.*)$/);
          if (!match || /\d/.test(match[2]) !== ordered) break;
          let itemText = match[3];
          index += 1;
          while (index < lines.length) {
            if (/^\s*$/.test(lines[index])) {
              let next = index;
              while (next < lines.length && /^\s*$/.test(lines[next])) next += 1;
              const nextMatch = next < lines.length ? lines[next].match(/^(\s{0,3})([-+*]|\d{1,9}[.)])\s+/) : null;
              if (nextMatch && /\d/.test(nextMatch[2]) === ordered) index = next;
              break;
            }
            const continuation = lines[index].match(/^\s{2,}(.*)$/);
            const nestedList = lines[index].match(/^\s{0,3}([-+*]|\d{1,9}[.)])\s+/);
            if (continuation && !nestedList) {
              itemText += `\n${continuation[1]}`;
              index += 1;
            } else {
              break;
            }
          }
          const item = h('li');
          item.append(renderInline(itemText));
          list.append(item);
          if (index < lines.length && /^\s*$/.test(lines[index])) {
            let next = index;
            while (next < lines.length && /^\s*$/.test(lines[next])) next += 1;
            const nextMatch = next < lines.length ? lines[next].match(/^(\s{0,3})([-+*]|\d{1,9}[.)])\s+/) : null;
            if (nextMatch && /\d/.test(nextMatch[2]) === ordered) index = next;
            else break;
          }
        }
        fragment.append(list);
        continue;
      }

      if (line.includes('|') && index + 1 < lines.length && isTableDelimiter(lines[index + 1])) {
        const header = splitTableRow(line);
        const alignments = splitTableRow(lines[index + 1]).map((cell) => {
          const left = cell.startsWith(':');
          const right = cell.endsWith(':');
          return left && right ? 'center' : right ? 'right' : left ? 'left' : '';
        });
        index += 2;
        const table = h('table');
        const thead = h('thead');
        const headRow = h('tr');
        header.forEach((cell, cellIndex) => {
          const th = h('th');
          if (alignments[cellIndex]) th.setAttribute('data-align', alignments[cellIndex]);
          th.append(renderInline(cell));
          headRow.append(th);
        });
        thead.append(headRow);
        const tbody = h('tbody');
        while (index < lines.length && lines[index].includes('|') && !/^\s*$/.test(lines[index])) {
          const cells = splitTableRow(lines[index]);
          const row = h('tr');
          for (let cellIndex = 0; cellIndex < Math.max(header.length, cells.length); cellIndex += 1) {
            const td = h('td');
            if (alignments[cellIndex]) td.setAttribute('data-align', alignments[cellIndex]);
            td.append(renderInline(cells[cellIndex] || ''));
            row.append(td);
          }
          tbody.append(row);
          index += 1;
        }
        table.append(thead, tbody);
        const label = (table.querySelector('th')?.textContent || '').trim() || 'Table';
        fragment.append(
          h('div', { class: 'md-table', tabindex: '0', role: 'region', 'aria-label': label }, table)
        );
        continue;
      }

      const paragraph = [];
      while (index < lines.length && !startsBlock(lines, index)) {
        paragraph.push(lines[index]);
        index += 1;
      }
      if (paragraph.length) {
        const element = h('p');
        element.append(renderInline(paragraph.join('\n')));
        fragment.append(element);
      } else {
        index += 1;
      }
    }
    return fragment;
  }

  function startsBlock(lines, index) {
    const line = lines[index];
    if (!line || /^\s*$/.test(line)) return true;
    if (/^\s{0,3}(`{3,}|~{3,})/.test(line)) return true;
    if (/^(#{1,6})\s+/.test(line)) return true;
    if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) return true;
    if (/^\s{0,3}>/.test(line)) return true;
    if (/^(\s{0,3})([-+*]|\d{1,9}[.)])\s+/.test(line)) return true;
    if (line.includes('|') && index + 1 < lines.length && isTableDelimiter(lines[index + 1])) return true;
    return false;
  }

  function splitTableRow(line) {
    let value = String(line).trim();
    if (value.startsWith('|')) value = value.slice(1);
    if (value.endsWith('|')) value = value.slice(0, -1);
    return value.split('|').map((cell) => cell.trim());
  }

  function isTableDelimiter(line) {
    const cells = splitTableRow(line);
    return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell));
  }

  function escapeRegExp(value) {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function renderInline(source) {
    const fragment = document.createDocumentFragment();
    const text = String(source ?? '');
    let buffer = '';
    let index = 0;

    const flush = () => {
      if (!buffer) return;
      fragment.append(document.createTextNode(buffer));
      buffer = '';
    };

    while (index < text.length) {
      const char = text[index];

      if (char === '\\' && index + 1 < text.length && /[\\`*_{}[\]()#+\-.!]/.test(text[index + 1])) {
        buffer += text[index + 1];
        index += 2;
        continue;
      }

      if (char === '`') {
        let run = 1;
        while (text[index + run] === '`') run += 1;
        const close = text.indexOf('`'.repeat(run), index + run);
        if (close !== -1) {
          flush();
          const code = text.slice(index + run, close).replace(/\n/g, ' ');
          fragment.append(h('code', {}, code));
          index = close + run;
          continue;
        }
      }

      if (text.startsWith('**', index) || text.startsWith('__', index)) {
        const delimiter = text.slice(index, index + 2);
        const close = text.indexOf(delimiter, index + 2);
        if (close > index + 2) {
          flush();
          const strong = h('strong');
          strong.append(renderInline(text.slice(index + 2, close)));
          fragment.append(strong);
          index = close + 2;
          continue;
        }
      }

      if (char === '*' || char === '_') {
        const previousIsWord = index > 0 && /[A-Za-z0-9]/.test(text[index - 1]);
        if (char === '_' && previousIsWord) {
          buffer += char;
          index += 1;
          continue;
        }
        const close = text.indexOf(char, index + 1);
        const nextChar = close !== -1 ? text[close + 1] : '';
        const canClose =
          close > index + 1 &&
          !/\s/.test(text[index + 1]) &&
          !/\s/.test(text[close - 1]) &&
          !(char === '_' && /[A-Za-z0-9]/.test(nextChar || ''));
        if (canClose) {
          flush();
          const emphasis = h('em');
          emphasis.append(renderInline(text.slice(index + 1, close)));
          fragment.append(emphasis);
          index = close + 1;
          continue;
        }
      }

      if (char === '[') {
        const closeBracket = text.indexOf(']', index + 1);
        if (closeBracket !== -1 && text[closeBracket + 1] === '(') {
          const closeParen = text.indexOf(')', closeBracket + 2);
          if (closeParen !== -1) {
            flush();
            const label = text.slice(index + 1, closeBracket);
            const rawHref = text.slice(closeBracket + 2, closeParen);
            const href = safeHref(rawHref);
            if (href) {
              const anchor = h('a', { href, target: '_blank', rel: 'noopener noreferrer' });
              anchor.append(renderInline(label));
              fragment.append(anchor);
            } else {
              fragment.append(renderInline(label));
            }
            index = closeParen + 1;
            continue;
          }
        }
      }

      if (char === '\n') {
        flush();
        fragment.append(h('br'));
        index += 1;
        continue;
      }

      buffer += char;
      index += 1;
    }
    flush();
    return fragment;
  }

  function safeHref(raw) {
    const value = String(raw ?? '').trim();
    if (!value) return null;
    try {
      const url = new URL(value, window.location.href);
      if (/^https?:$/.test(url.protocol) || url.protocol === 'mailto:' || url.protocol === 'tel:') {
        return url.href;
      }
      return null;
    } catch {
      return null;
    }
  }

  function createCodeBlock(code, language) {
    const normalized = normalizeLang(language);
    const label = language || (normalized ? normalized : 'text');
    const languageEl = h('span', { class: 'code-block__lang' }, label);
    const copy = h('button', { class: 'code-block__copy', type: 'button', 'aria-label': t('code.copy') }, t('code.copy'));
    copy.addEventListener('click', async () => {
      const ok = await copyText(code);
      copy.textContent = ok ? t('code.copied') : t('code.failed');
      copy.setAttribute('aria-label', ok ? t('code.copied') : t('code.failed'));
      window.setTimeout(() => {
        copy.textContent = t('code.copy');
        copy.setAttribute('aria-label', t('code.copy'));
      }, 1600);
    });
    const head = h('div', { class: 'code-block__head' }, languageEl, copy);
    const codeEl = h('code');
    codeEl.append(highlightCode(code, normalized));
    const pre = h(
      'pre',
      { class: 'code-block__pre', tabindex: '0', role: 'region', 'aria-label': `${language || 'Code'} snippet` },
      codeEl
    );
    return h('div', { class: 'code-block' }, head, pre);
  }

  const LANGUAGE_ALIASES = {
    rust: 'rust',
    rs: 'rust',
    js: 'js',
    javascript: 'js',
    jsx: 'js',
    ts: 'js',
    tsx: 'js',
    typescript: 'js',
    mjs: 'js',
    cjs: 'js',
    json: 'json',
    jsonc: 'json',
    sh: 'sh',
    bash: 'sh',
    shell: 'sh',
    zsh: 'sh',
    fish: 'sh',
    yaml: 'yaml',
    yml: 'yaml',
  };

  const EXTENSION_LANGUAGE = {
    rs: 'rust',
    js: 'js',
    mjs: 'js',
    cjs: 'js',
    jsx: 'js',
    ts: 'js',
    tsx: 'js',
    json: 'json',
    sh: 'sh',
    bash: 'sh',
    zsh: 'sh',
    yml: 'yaml',
    yaml: 'yaml',
  };

  const KEYWORDS = {
    rust: new Set(
      'fn let mut pub use mod struct enum impl trait for while loop if else match return async await move ref self Self where const static unsafe crate super dyn break continue in as type union'.split(
        ' '
      )
    ),
    js: new Set(
      'const let var function return if else for while do switch case break continue class extends new this typeof instanceof in of await async try catch finally throw import from export default delete void yield static get set'.split(
        ' '
      )
    ),
    sh: new Set(
      'if then else elif fi for while do done case esac function return export local echo cd ls cat grep sed awk curl git npm node cargo source unset'.split(
        ' '
      )
    ),
    yaml: new Set([]),
    json: new Set([]),
  };

  const BOOLEAN_WORDS = new Set(['true', 'false', 'null', 'undefined', 'yes', 'no', 'on', 'off']);

  const LANGUAGE_CONFIG = {
    rust: { line: '//', block: ['/*', '*/'], strings: ['"', "'"], keywords: KEYWORDS.rust },
    js: { line: '//', block: ['/*', '*/'], strings: ['"', "'", '`'], keywords: KEYWORDS.js },
    json: { line: '//', block: null, strings: ['"'], keywords: KEYWORDS.json },
    sh: { line: '#', block: null, strings: ['"', "'"], keywords: KEYWORDS.sh },
    yaml: { line: '#', block: null, strings: ['"', "'"], keywords: KEYWORDS.yaml },
  };

  function normalizeLang(language) {
    const value = String(language || '').toLowerCase();
    return LANGUAGE_ALIASES[value] || null;
  }

  function langFromPath(path) {
    const match = String(path || '').toLowerCase().match(/\.([a-z0-9]+)$/);
    return match ? EXTENSION_LANGUAGE[match[1]] || null : null;
  }

  function highlightCode(code, language) {
    const config = LANGUAGE_CONFIG[language];
    const fragment = document.createDocumentFragment();
    if (!config) {
      fragment.append(document.createTextNode(code));
      return fragment;
    }

    let index = 0;
    let buffer = '';
    const flush = () => {
      if (!buffer) return;
      fragment.append(document.createTextNode(buffer));
      buffer = '';
    };
    const push = (className, value) => {
      flush();
      fragment.append(h('span', { class: className }, value));
    };

    while (index < code.length) {
      const char = code[index];
      const rest = code.slice(index);

      if (config.line) {
        const hashComment = config.line === '#' && (index === 0 || /\s/.test(code[index - 1]));
        if (rest.startsWith(config.line) && (config.line !== '#' || hashComment)) {
          let end = code.indexOf('\n', index);
          if (end === -1) end = code.length;
          push('tok-com', code.slice(index, end));
          index = end;
          continue;
        }
      }

      if (config.block && rest.startsWith(config.block[0])) {
        let end = code.indexOf(config.block[1], index + config.block[0].length);
        end = end === -1 ? code.length : end + config.block[1].length;
        push('tok-com', code.slice(index, end));
        index = end;
        continue;
      }

      if (config.strings.includes(char)) {
        let end = index + 1;
        while (end < code.length) {
          if (code[end] === '\\') {
            end += 2;
            continue;
          }
          if (code[end] === char) {
            end += 1;
            break;
          }
          end += 1;
        }
        push('tok-str', code.slice(index, end));
        index = end;
        continue;
      }

      if (/[0-9]/.test(char) && (index === 0 || !/[A-Za-z0-9_$]/.test(code[index - 1]))) {
        let end = index + 1;
        while (end < code.length && /[0-9a-fA-FxXoObB._]/.test(code[end])) end += 1;
        push('tok-num', code.slice(index, end));
        index = end;
        continue;
      }

      if (/[A-Za-z_$]/.test(char)) {
        let end = index + 1;
        while (end < code.length && /[A-Za-z0-9_$]/.test(code[end])) end += 1;
        const word = code.slice(index, end);
        if (config.keywords.has(word)) push('tok-key', word);
        else if (BOOLEAN_WORDS.has(word)) push('tok-bool', word);
        else buffer += word;
        index = end;
        continue;
      }

      buffer += char;
      index += 1;
    }
    flush();
    return fragment;
  }

