--[[
  notes.lua — pandoc Lua filter for the expositions.

  The build script (build.mjs) rewrites the LaTeX before pandoc sees it so that
  every theorem-like environment becomes a Div whose class is the env name,
  optionally starting with a Div.thmtitle holding the optional [title].
  It passes a JSON config (path in metadata `notes-config`) describing those
  environments and the bibliography.

  This filter then reproduces LaTeX's behaviour:
    * section numbers (1, 1.1, 1.1.1)
    * theorem counters, shared counters and per-section resets
    * figure numbers
    * \label / \ref resolution (in text *and* inside math)
    * \cite → [BLR93]-style links plus a References list
    * cleanup of PDF-only line breaks
]]

local stringify = pandoc.utils.stringify

local cfg = { envs = {}, bib = {} }
local labels = {}          -- label -> { num = "2.1", kind = "Theorem" }
local sec = { 0, 0, 0 }    -- section / subsection / subsubsection
local counters = {}        -- counter name -> value
local fig_count = 0
local cited = {}           -- key -> true

local function read_config(meta)
  local path = meta['notes-config'] and stringify(meta['notes-config'])
  if not path then return end
  local fh = io.open(path, 'r')
  if not fh then return end
  cfg = pandoc.json.decode(fh:read('a'), false)
  fh:close()
end

-- what LaTeX's \ref prints for an unnumbered environment: the last number set
local current_label = '??'

local function sec_prefix()
  if sec[1] == 0 then return '' end
  return tostring(sec[1]) .. '.'
end

------------------------------------------------------------------------------
-- label helpers
------------------------------------------------------------------------------

-- Remove the first label Span from a list of inlines; return the label.
local function pull_label_inlines(inls)
  local out, found = pandoc.Inlines{}, nil
  for _, il in ipairs(inls) do
    if not found and il.t == 'Span' and il.attributes.label then
      found = il.attributes.label
    else
      out:insert(il)
    end
  end
  -- trim leading whitespace left behind
  while #out > 0 and (out[1].t == 'Space' or out[1].t == 'SoftBreak') do
    out:remove(1)
  end
  return out, found
end

-- Look for a \label in the leading paragraphs of a block list (not inside
-- nested theorem Divs). Empty paragraphs left behind are removed.
local function pull_label(blocks)
  local found
  for i, b in ipairs(blocks) do
    if b.t == 'Para' or b.t == 'Plain' then
      local inls, l = pull_label_inlines(b.content)
      if l then
        found = l
        if #inls == 0 then blocks:remove(i) else b.content = inls end
        break
      end
    end
  end
  return found
end

local function is_empty_label_para(b)
  if b.t ~= 'Para' and b.t ~= 'Plain' then return false end
  for _, il in ipairs(b.content) do
    if not (il.t == 'Span' and il.attributes.label) and il.t ~= 'Space'
       and il.t ~= 'SoftBreak' then
      return false
    end
  end
  return true
end

------------------------------------------------------------------------------
-- pass 1: numbering, in document order
------------------------------------------------------------------------------

local number_blocks -- forward declaration

local function head_span(classes, inlines)
  return pandoc.Span(inlines, pandoc.Attr('', classes))
end

local function process_env(div, envname)
  local env = cfg.envs[envname]
  local blocks = div.content

  -- optional title: \begin{theorem}[Title]
  local title
  if blocks[1] and blocks[1].t == 'Div' and blocks[1].classes:includes('thmtitle') then
    local tb = blocks:remove(1)
    if tb.content[1] then title = tb.content[1].content end
  end

  local label = pull_label(blocks)

  local num
  if env.numbered then
    local c = env.counter
    counters[c] = (counters[c] or 0) + 1
    num = (env.within == 'section' and sec_prefix() or '') .. counters[c]
    current_label = num
  end
  if label then
    labels[label] = { num = num or current_label, kind = env.name }
    div.identifier = label
  end

  -- build the heading:  Theorem 2.1 (Title).
  local head = pandoc.Inlines{ head_span({ 'thm-name' }, { pandoc.Str(env.name) }) }
  if num then
    head:insert(pandoc.Space())
    head:insert(head_span({ 'thm-num' }, { pandoc.Str(num) }))
  end
  if title then
    head:insert(pandoc.Space())
    local t = pandoc.Inlines{ pandoc.Str('(') }
    t:extend(title)
    t:insert(pandoc.Str(')'))
    head:insert(head_span({ 'thm-title' }, t))
  end

  div.classes = { 'thm', 'thm-' .. envname, 'style-' .. env.style }
  div.attributes['data-kind'] = env.name
  if num then div.attributes['data-num'] = num end

  -- recurse first, so nested theorems are numbered in order
  div.content = number_blocks(blocks)

  if env.style == 'algorithm' then
    -- block heading above the body
    div.content:insert(1, pandoc.Div({ pandoc.Plain(head) }, pandoc.Attr('', { 'thm-head' })))
  else
    -- run-in heading:  **Theorem 2.1.** text…
    head:insert(pandoc.Str('.'))
    local h = head_span({ 'thm-head' }, head)
    local first = div.content[1]
    if first and (first.t == 'Para' or first.t == 'Plain') then
      first.content:insert(1, pandoc.Space())
      first.content:insert(1, h)
    else
      div.content:insert(1, pandoc.Para({ h }))
    end
  end
  return div
end

local function process_proof(div)
  local blocks = div.content
  local title = { pandoc.Str('Proof') }
  if blocks[1] and blocks[1].t == 'Div' and blocks[1].classes:includes('thmtitle') then
    local tb = blocks:remove(1)
    if tb.content[1] then title = tb.content[1].content end
  end
  -- amsthm's \@addpunct: add a period unless one is already there
  local last = stringify(title)
  if not last:match('[%.%?!:]%s*$') then
    title = pandoc.Inlines(title)
    title:insert(pandoc.Str('.'))
  end

  div.content = number_blocks(blocks)
  div.classes = { 'proof' }

  local h = head_span({ 'proof-head' }, title)
  local first = div.content[1]
  if first and (first.t == 'Para' or first.t == 'Plain') then
    first.content:insert(1, pandoc.Space())
    first.content:insert(1, h)
  else
    div.content:insert(1, pandoc.Para({ h }))
  end

  -- tombstone
  local qed = pandoc.Span({ pandoc.Str('∎') }, pandoc.Attr('', { 'qed' }))
  local lastb = div.content[#div.content]
  if lastb and (lastb.t == 'Para' or lastb.t == 'Plain') then
    lastb.content:insert(qed)
  else
    div.content:insert(pandoc.Para({ qed }))
  end

  -- wrap the body (everything after the heading) so it can collapse
  return div
end

local function process_header(h)
  if h.classes:includes('unnumbered') then return h end
  local lvl = h.level
  if lvl <= 3 then
    sec[lvl] = sec[lvl] + 1
    for i = lvl + 1, 3 do sec[i] = 0 end
    if lvl == 1 then
      for name, env in pairs(cfg.envs) do
        if env.within == 'section' then counters[env.counter] = 0 end
      end
    end
    local parts = {}
    for i = 1, lvl do parts[#parts + 1] = tostring(sec[i]) end
    local num = table.concat(parts, '.')
    current_label = num
    local inls, l = pull_label_inlines(h.content)
    h.content = inls
    local label = l or (h.identifier ~= '' and h.identifier or nil)
    if label then labels[label] = { num = num, kind = 'Section' } end
    h.content:insert(1, pandoc.Space())
    h.content:insert(1, pandoc.Span({ pandoc.Str(num) }, pandoc.Attr('', { 'secnum' })))
    h.attributes['data-num'] = num
  end
  return h
end

local function process_figure(f)
  local cap = f.caption.long
  -- like LaTeX: a figure without \caption gets no number and no caption
  if #cap == 0 or pandoc.utils.stringify(cap) == '' then
    if f.identifier ~= '' then labels[f.identifier] = { num = current_label, kind = 'Figure' } end
    f.caption.long = {}
    f.content = number_blocks(f.content)
    return f
  end
  fig_count = fig_count + 1
  local num = tostring(fig_count)
  current_label = num
  if f.identifier ~= '' then labels[f.identifier] = { num = num, kind = 'Figure' } end
  local lab = pandoc.Span({ pandoc.Str('Figure ' .. num .. ':') }, pandoc.Attr('', { 'fig-label' }))
  if cap[1] and (cap[1].t == 'Plain' or cap[1].t == 'Para') then
    cap[1].content:insert(1, pandoc.Space())
    cap[1].content:insert(1, lab)
  else
    f.caption.long = { pandoc.Plain({ lab }) }
  end
  f.attributes['data-num'] = num
  f.content = number_blocks(f.content)
  return f
end

number_blocks = function(blocks)
  local out = pandoc.Blocks{}
  for _, b in ipairs(blocks) do
    if b.t == 'Header' then
      out:insert(process_header(b))
    elseif b.t == 'Div' then
      local cls = b.classes[1]
      if cls and cfg.envs[cls] then
        out:insert(process_env(b, cls))
      elseif cls == 'proofx' then
        out:insert(process_proof(b))
      else
        b.content = number_blocks(b.content)
        out:insert(b)
      end
    elseif b.t == 'Figure' then
      out:insert(process_figure(b))
    elseif b.t == 'BulletList' or b.t == 'OrderedList' then
      for i, item in ipairs(b.content) do b.content[i] = number_blocks(item) end
      out:insert(b)
    elseif b.t == 'DefinitionList' then
      for _, item in ipairs(b.content) do
        for j, def in ipairs(item[2]) do item[2][j] = number_blocks(def) end
      end
      out:insert(b)
    elseif b.t == 'BlockQuote' then
      b.content = number_blocks(b.content)
      out:insert(b)
    elseif is_empty_label_para(b) then
      -- stray \label (e.g. after a tabular): drop it
    else
      out:insert(b)
    end
  end
  return out
end

------------------------------------------------------------------------------
-- pass 2: references, citations, math, line breaks
------------------------------------------------------------------------------

local function ref_text(label)
  local l = labels[label]
  if not l then
    io.stderr:write('[notes.lua] unresolved reference: ' .. label .. '\n')
    return '??'
  end
  return l.num
end

local function fix_math(m)
  local t = m.text
  t = t:gsub('\\eqref%s*{([^}]*)}', function(l) return '(' .. ref_text(l) .. ')' end)
  t = t:gsub('\\ref%s*{([^}]*)}', function(l) return ref_text(l) end)
  t = t:gsub('\\label%s*{[^}]*}', '')
  t = t:gsub('\\qedhere', '')
  m.text = t
  return m
end

local function fix_link(link)
  if link.attributes['reference-type'] then
    local label = link.attributes['reference']
    link.content = { pandoc.Str(ref_text(label)) }
    link.attributes['reference-type'] = nil
    link.attributes['reference'] = nil
    link.classes:insert('xref')
    return link
  end
end

local function fix_cite(cite)
  local out = pandoc.Inlines{ pandoc.Str('[') }
  for i, c in ipairs(cite.citations) do
    local entry = cfg.bib[c.id]
    if i > 1 then out:insert(pandoc.Str(', ')) end
    if entry then
      cited[c.id] = true
      out:insert(pandoc.Link({ pandoc.Str(entry.label) }, '#ref-' .. c.id, '',
        pandoc.Attr('', { 'cite' })))
    else
      io.stderr:write('[notes.lua] unknown citation: ' .. c.id .. '\n')
      out:insert(pandoc.Str('?'))
    end
  end
  out:insert(pandoc.Str(']'))
  return pandoc.Span(out, pandoc.Attr('', { 'citation' }))
end

local function is_ws(il) return il and (il.t == 'Space' or il.t == 'SoftBreak') end
local function is_display(il) return il and il.t == 'Math' and il.mathtype == 'DisplayMath' end

-- `\\` was used for page layout in the PDF. Keep it only where it reads as an
-- intentional break (the next word starts a new sentence); drop it at
-- paragraph ends, around display math, and mid-sentence.
local function fix_breaks(inls)
  local out = pandoc.Inlines{}
  for i, il in ipairs(inls) do
    if il.t == 'LineBreak' then
      local j = i + 1
      while is_ws(inls[j]) do j = j + 1 end
      local nxt = inls[j]
      local k = #out
      while k > 0 and is_ws(out[k]) do k = k - 1 end
      local prev = out[k]
      local nxt_is_qed = nxt and nxt.t == 'Span' and nxt.classes:includes('qed')
      if nxt == nil or nxt_is_qed or is_display(nxt) or is_display(prev) or prev == nil then
        -- drop
      elseif nxt.t == 'Str' and nxt.text:match('^%l') then
        out:insert(pandoc.Space())
      else
        out:insert(il)
      end
    else
      out:insert(il)
    end
  end
  while #out > 0 and (is_ws(out[#out]) or out[#out].t == 'LineBreak') do out:remove(#out) end
  return out
end

local function bibliography_block()
  local keys = {}
  for k in pairs(cited) do keys[#keys + 1] = k end
  if #keys == 0 then return nil end
  table.sort(keys, function(a, b) return cfg.bib[a].label < cfg.bib[b].label end)
  local html = { '<ol class="bib">' }
  for _, k in ipairs(keys) do
    local e = cfg.bib[k]
    html[#html + 1] = string.format(
      '<li id="ref-%s"><span class="bib-label">[%s]</span> <span class="bib-body">%s</span></li>',
      k, e.label, e.html)
  end
  html[#html + 1] = '</ol>'
  return {
    pandoc.Header(1, { pandoc.Str('References') }, pandoc.Attr('references', { 'unnumbered' })),
    pandoc.RawBlock('html', table.concat(html, '\n')),
  }
end

function Pandoc(doc)
  read_config(doc.meta)
  doc.blocks = number_blocks(doc.blocks)
  doc = doc:walk({
    Math = fix_math,
    Link = fix_link,
    Cite = fix_cite,
  })
  doc = doc:walk({
    Para = function(p) p.content = fix_breaks(p.content); if #p.content == 0 then return {} end return p end,
    Plain = function(p) p.content = fix_breaks(p.content); return p end,
  })
  local bib = bibliography_block()
  if bib then doc.blocks:extend(bib) end
  doc.meta['notes-config'] = nil
  return doc
end
