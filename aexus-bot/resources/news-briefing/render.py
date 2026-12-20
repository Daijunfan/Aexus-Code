"""Export an employee-authored news brief as an editable PPTX through PPT Master."""
import argparse
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import unicodedata
from urllib.parse import urlsplit
from xml.etree.ElementTree import Element, ElementTree, SubElement
from zipfile import ZipFile

from PIL import Image, ImageOps, UnidentifiedImageError


INK, MUTED, BLUE = '#18324C', '#54667F', '#205CE5'
LINUX_CJK_FONTS = (
    'Noto Sans CJK SC',
    'Source Han Sans SC',
    'Noto Sans SC',
    'WenQuanYi Micro Hei',
    'WenQuanYi Zen Hei',
    'Droid Sans Fallback',
)


def default_font():
    override = (os.environ.get('AEXUS_BRIEFING_FONT') or '').strip()
    if override:
        return override
    if sys.platform == 'darwin':
        return 'PingFang SC'
    if sys.platform.startswith('linux'):
        fc_list = shutil.which('fc-list')
        if fc_list:
            try:
                result = subprocess.run(
                    [fc_list, ':', 'family'],
                    capture_output=True,
                    text=True,
                    timeout=5,
                    check=False,
                )
                installed = {
                    name.strip()
                    for line in result.stdout.splitlines()
                    for name in line.split(',')
                    if name.strip()
                }
                for candidate in LINUX_CJK_FONTS:
                    if candidate in installed:
                        return candidate
            except OSError:
                pass
        return LINUX_CJK_FONTS[0]
    return 'Microsoft YaHei'


FONT = default_font()
THEMES = {
    'dispatch': dict(paper='#F4F7FC', ink='#18283E', muted='#4B6079', accent='#245CB2', tint='#E4EBF6', cover='#172A45'),
    'field': dict(paper='#F8F4EB', ink='#21342C', muted='#496255', accent='#2F6B57', tint='#E7EDE0', cover='#1D3D34'),
    'analysis': dict(paper='#FBF7F2', ink='#302731', muted='#655366', accent='#823F65', tint='#F1E5EA', cover='#39263B'),
}
LAYOUTS = {'briefs', 'story', 'photo', 'metrics', 'timeline', 'comparison'}


def rect(parent, x, y, width, height, fill, *, radius=0, stroke=None):
    attrs = {'x': str(x), 'y': str(y), 'width': str(width), 'height': str(height), 'fill': fill}
    if radius:
        attrs['rx'] = str(radius)
    if stroke:
        attrs.update({'stroke': stroke, 'stroke-width': '1.5'})
    SubElement(parent, 'rect', attrs)


def text(parent, value, x, y, size, color=INK, bold=False, *, font=None):
    attrs = {'x': str(x), 'y': str(y), 'font-family': font or FONT, 'font-size': str(size), 'fill': color}
    if bold:
        attrs['font-weight'] = '700'
    element = SubElement(parent, 'text', attrs)
    element.text = value
    return element


def wrapped(value, width):
    """Wrap CJK and mixed text at a conservative rendered width."""
    tokens = re.findall(r'[A-Za-z0-9][A-Za-z0-9./+@_%:~-]*|[\t ]+|.', value.strip(), re.DOTALL)
    rows, row, used = [], '', 0
    for token in tokens:
        units = measure(token)
        if not row and token.isspace():
            continue
        if row and (used + units > width or token == '\n'):
            rows.append(row.rstrip())
            row, used = '', 0
        if token != '\n' and (row or not token.isspace()):
            row += token
            used += units
    if row:
        rows.append(row.rstrip())
    return rows


def measure(value):
    return sum(1 if unicodedata.east_asian_width(ch) in 'WF' else .60 for ch in value)


def paragraph(parent, value, x, y, width, max_rows, size, *, minimum=None, color=INK, bold=False):
    for chosen in range(size, (minimum or size) - 1, -1):
        limit = width / (chosen * 1.05)
        rows = wrapped(value, limit)
        if rows and len(rows) <= max_rows and all(measure(row) <= limit for row in rows):
            block = text(parent, rows[0], x, y, chosen, color, bold)
            line_height = round(chosen * 1.32)
            top = y - chosen * 1.25
            frame_height = chosen * 1.65 + (len(rows) - 1) * line_height
            block.set('data-pptx-frame', f'{x} {top:g} {width} {frame_height:g}')
            block.set('data-pptx-text-baseline', 'metrics-v1')
            for row in rows[1:]:
                SubElement(block, 'tspan', {'x': str(x), 'dy': str(line_height)}).text = row
            return y + (len(rows) - 1) * line_height
    raise ValueError(f'Text exceeds the slide slot at the minimum readable size: {value[:55]!r}')


def group(parent, name, bounds):
    return SubElement(parent, 'g', {'id': name, 'data-pptx-bounds': ' '.join(map(str, bounds))})


def link(parent, url, value, x, y, width, font=15):
    ref = SubElement(parent, 'a', {'href': url})
    paragraph(ref, value, x, y, width, 1, font, minimum=13, color=BLUE, bold=True)


def canvas(number, total, theme, role):
    page = Element('svg', {
        'xmlns': 'http://www.w3.org/2000/svg', 'viewBox': '0 0 1280 720', 'lang': 'zh-CN',
        'font-family': FONT, 'data-pptx-page-role': role,
    })
    cover = role == 'cover'
    SubElement(page, 'rect', {'x':'0','y':'0','width':'1280','height':'720','fill':theme['cover'] if cover else theme['paper'],
                            'id':'page-background','data-pptx-role':'background'})
    footer = group(page, 'page-number', (1140, 668, 95, 31))
    text(footer, f'{number:02d} / {total:02d}', 1161, 692, 15, '#CBD6E4' if cover else theme['muted'])
    return page


def safe_asset(brief_dir, visual, picture_dir, index, width, height):
    if not visual:
        return None
    source = (brief_dir / visual['file']).resolve()
    if not source.is_relative_to(brief_dir) or not source.is_file():
        raise ValueError('Visuals must point to existing images below the brief directory')
    if source.stat().st_size > 20 * 1024 * 1024:
        raise ValueError('A briefing image must be smaller than 20 MiB')
    destination = picture_dir / f'story-{index:02d}.jpg'
    try:
        with Image.open(source) as opened:
            if opened.width * opened.height > 25_000_000 or opened.width < 64 or opened.height < 64:
                raise ValueError('Visual dimensions are outside the supported range')
            image = ImageOps.exif_transpose(opened).convert('RGBA')
            paper = Image.new('RGBA', image.size, 'white')
            paper.alpha_composite(image)
            ImageOps.pad(paper.convert('RGB'), (width * 2, height * 2), method=Image.Resampling.LANCZOS,
                         color='white').save(
                destination, quality=91, optimize=True,
            )
    except (UnidentifiedImageError, OSError, Image.DecompressionBombError) as error:
        raise ValueError('A briefing visual is not a readable raster image') from error
    return f'../images/{destination.name}'


def required_text(item, key):
    value = item.get(key) if isinstance(item, dict) else None
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f'{key} must be nonempty text')
    return value.strip()


def public_link(value):
    url = urlsplit(value)
    if url.scheme not in ('http','https') or not url.hostname or url.username or url.password:
        raise ValueError('Story sources must be absolute HTTP(S) links without credentials')


def validate_brief(brief):
    for key in ('edition', 'window', 'overview'):
        required_text(brief, key)
    items = brief.get('items')
    if not isinstance(items, list) or len(items) > 5:
        raise ValueError('items must be a list containing at most five stories')
    for item in items:
        for key in ('title', 'summary', 'impact', 'source', 'url'):
            required_text(item, key)
        public_link(item['url'])
        visual = item.get('visual')
        if visual is not None:
            required_text(visual, 'file')
            required_text(visual, 'credit')
            if visual.get('url'):
                public_link(visual['url'])
        facts = item.get('evidence', [])
        if not isinstance(facts, list) or len(facts) > 3:
            raise ValueError('evidence must contain at most three label/value rows')
        for row in facts:
            required_text(row, 'label')
            required_text(row, 'value')
        flow = item.get('flow', [])
        if not isinstance(flow, list) or (flow and not 2 <= len(flow) <= 4) or (facts and flow):
            raise ValueError('use evidence or a flow of two to four steps')
        for step in flow:
            required_text(step, 'label')
            required_text(step, 'value')
        metrics = item.get('metrics', [])
        if not isinstance(metrics, list) or (metrics and not 1 <= len(metrics) <= 3) or (metrics and (facts or flow)):
            raise ValueError('use one of metrics, evidence or flow for each story')
        for metric in metrics:
            required_text(metric, 'label')
            required_text(metric, 'value')
    return items


def story_layout(item):
    for key, layout in [('metrics', 'metrics'), ('flow', 'timeline'), ('evidence', 'comparison'), ('visual', 'photo')]:
        if item.get(key):
            return layout
    return 'story'


def is_short(item):
    return story_layout(item) == 'story' and measure(item['summary']) + measure(item['impact']) <= 145


def page_plan(brief, items):
    supplied = brief.get('pages')
    shorts = [index for index, item in enumerate(items, 1) if is_short(item)]
    if supplied is None:
        plans = [{'layout':story_layout(item), 'items':[index]}
                 for index, item in enumerate(items, 1) if index not in shorts]
        while shorts:
            count = 3 if len(shorts) >= 3 and len(shorts) != 4 else min(2, len(shorts))
            indices, shorts = shorts[:count], shorts[count:]
            plans.append({'layout':'briefs' if len(indices) > 1 else 'story', 'items':indices})
        return sorted(plans, key=lambda page: min(page['items']))
    if not isinstance(supplied, list) or len(supplied) > len(items):
        raise ValueError('pages must be an ordered list of content pages')
    used, single_shorts = [], 0
    for page in supplied:
        layout = required_text(page, 'layout')
        indices = page.get('items')
        if layout not in LAYOUTS or not isinstance(indices, list) or not indices or any(
            type(index) is not int or not 1 <= index <= len(items) for index in indices
        ):
            raise ValueError('each content page must use a supported layout and one-based item numbers')
        if page.get('title') is not None:
            required_text(page, 'title')
        if layout == 'briefs':
            if not 2 <= len(indices) <= 3 or any(not is_short(items[index-1]) for index in indices):
                raise ValueError('a briefs page uses two or three short stories without a standalone visual or data structure')
        elif len(indices) != 1 or layout != story_layout(items[indices[0]-1]):
            raise ValueError('select a page layout that matches the supplied source picture or evidence structure')
        elif is_short(items[indices[0]-1]):
            single_shorts += 1
        used.extend(indices)
    if sorted(used) != list(range(1, len(items)+1)):
        raise ValueError('every chosen story must appear on exactly one content page')
    if single_shorts > 1:
        raise ValueError('combine thin stories on a shared briefs page')
    return supplied


def edition_theme(brief, plans):
    name = brief.get('theme')
    if name is not None:
        if not isinstance(name, str) or name not in THEMES:
            raise ValueError('theme must be dispatch, field or analysis')
        return name, THEMES[name]
    layouts = [page['layout'] for page in plans]
    name = 'field' if layouts and layouts[0] == 'photo' else         'analysis' if any(layout in {'metrics', 'comparison'} for layout in layouts) else 'dispatch'
    return name, THEMES[name]


def write_cover(project, brief, items, plans, theme_name, theme):
    page = canvas(1, len(plans) + 1, theme, 'cover')
    x = 112 if theme_name == 'field' else 64
    y = 223 if theme_name == 'analysis' else 176
    heading = group(page, 'edition-heading', (x, y-82, 1100, 176))
    text(heading, brief['edition'], x, y-48, 20, '#D7E3EF')
    paragraph(heading, '每日新闻简报', x, y+43, 1040, 1, 66, bold=True, color='#FFFFFF')
    lead = group(page, 'editorial-summary', (x, y+132, 1110, 172))
    paragraph(lead, brief['overview'], x, y+172, 1080, 4, 30, minimum=24, color='#E7EFF7')
    scope = group(page, 'briefing-window', (x, 614, 1040, 52))
    paragraph(scope, brief['window'], x, 650, 1010, 1, 17, minimum=15, color='#CBD6E4')
    ElementTree(page).write(project / 'svg_output' / '01_overview.svg', encoding='unicode')


def write_evidence(page, facts, x, y, width, theme):
    normal = {'align':'l', 'valign':'middle', 'padding':{'left':12, 'right':10, 'top':0, 'bottom':0}}
    def cell(value, size, fill, foreground, bold=False):
        return {**normal, 'text':value, 'font_size':size, 'fill':fill, 'color':foreground, 'bold':bold}
    left_width = 158 if width < 800 else 224
    right_width = width-left_width
    height = 35 + 48*len(facts)
    table = group(page, 'story-details-table', (x, y, width, height))
    table.set('data-pptx-replace-with', 'table')
    metadata = SubElement(table, 'metadata', {'type':'application/json'})
    rows = []
    rect(table, x, y, width, 35, theme['cover'])
    text(table, '维度', x+12, y+23, 16, '#FFFFFF', True)
    text(table, '可核对的信息', x+left_width+12, y+23, 16, '#FFFFFF', True)
    for index, entry in enumerate(facts):
        row = y + 35 + index*48
        fill = theme['tint'] if index % 2 == 0 else '#FFFFFF'
        rows.append([cell(entry['label'], 17, fill, theme['ink'], True), cell(entry['value'], 18, fill, theme['ink'])])
        rect(table, x, row, width, 48, fill)
        paragraph(table, entry['label'], x+12, row+23, left_width-22, 1, 17, bold=True, color=theme['ink'])
        paragraph(table, entry['value'], x+left_width+12, row+20, right_width-22, 2, 18, color=theme['ink'])
    metadata.text = json.dumps({
        'schema':'ppt-master.semantic-table.v2', 'name':'story-details-table',
        'x':x, 'y':y, 'width':width, 'height':height,
        'style':{'font_family':FONT, 'band_row':False},
        'columns':[cell('维度',16,theme['cover'],'#FFFFFF',True),cell('可核对的信息',16,theme['cover'],'#FFFFFF',True)],
        'column_widths':[left_width,right_width], 'row_heights':[35]+[48]*len(rows), 'rows':rows,
    }, ensure_ascii=False)


def heading(page, title, topic, theme):
    area = group(page, 'headline', (54, 30, 1169, 118))
    paragraph(area, title, 54, 71, 1150, 2, 37, minimum=30, color=theme['ink'], bold=True)
    if topic:
        paragraph(area, topic, 55, 138, 1120, 1, 17, minimum=15, color=theme['accent'], bold=True)


def source_link(page, item, x, y, width, theme):
    ref = SubElement(page, 'a', {'href': item['url']})
    attribution = item['source'] + (' · ' + item['time'] if item.get('time') else '')
    paragraph(ref, attribution, x, y, width, 1, 16, minimum=14, color=theme['accent'], bold=True)


def story_text(page, item, x, y, width, theme, *, large=False):
    words = group(page, 'story-explanation', (x, y-41 if large else y-31, width, 330 if large else 240))
    end = paragraph(words, item['summary'], x, y, width-8, 5 if large else 4,
                    31 if large else 24, minimum=21, color=theme['ink'])
    if large:
        # A single line divides the report from its consequence.
        rect(words, x, end+26, width, 2, theme['accent'])
        paragraph(words, item['impact'], x, end+67, width-8, 3, 25, minimum=21, color=theme['muted'])
    else:
        paragraph(words, item['impact'], x, end+45, width-8, 3, 20, minimum=18, color=theme['muted'])


def write_metrics(page, item, width, theme):
    metrics = item['metrics']
    column = width//len(metrics)
    area = group(page, 'numeric-evidence', (54, 170, width, 175))
    for index, metric in enumerate(metrics):
        x = 54 + index*column
        paragraph(area, metric['value'], x, 260, column-14, 1, 62, minimum=38, color=theme['accent'], bold=True)
        paragraph(area, metric['label'], x, 313, column-14, 2, 21, minimum=17, color=theme['ink'])
    story_text(page, item, 54, 397, width, theme)


def write_timeline(page, item, width, theme, side_picture):
    steps = item['flow']
    area = group(page, 'ordered-events', (54, 174, width, 190))
    if side_picture:
        for index, step in enumerate(steps):
            y = 199+49*index
            text(area, f'{index+1:02d}', 54, y, 17, theme['accent'], True)
            paragraph(area, step['label'], 91, y, 139, 1, 19, minimum=16, bold=True, color=theme['ink'])
            paragraph(area, step['value'], 245, y, width-198, 1, 17, minimum=15, color=theme['muted'])
    else:
        column = width//len(steps)
        rect(area, 54, 220, width, 2, theme['accent'])
        for index, step in enumerate(steps):
            x = 54+index*column
            text(area, f'{index+1:02d}', x, 206, 18, theme['accent'], True)
            paragraph(area, step['label'], x, 260, column-22, 2, 23, minimum=18, bold=True, color=theme['ink'])
            paragraph(area, step['value'], x, 329, column-22, 2, 19, minimum=17, color=theme['muted'])
    story_text(page, item, 54, 398, width, theme)


def write_photo(page, item, project, asset_dir, number, theme, x, y, width, height):
    area = group(page, 'source-picture', (x, y, width, height+30))
    picture = safe_asset(asset_dir, item['visual'], project/'images', number, width, height)
    SubElement(area, 'image', {'x':str(x), 'y':str(y), 'width':str(width), 'height':str(height), 'href':picture})
    paragraph(area, item['visual']['credit'], x+1, y+height+23, width-3, 1, 15, minimum=13, color=theme['muted'])


def write_briefs(page, selected, theme):
    if len(selected) == 2:
        for index, item in enumerate(selected):
            x = 54 + index*601
            area = group(page, f'short-story-{index+1}', (x, 186, 558, 402))
            rect(area, x, 186, 558, 2, theme['accent'])
            title_end = paragraph(area, item['title'], x, 236, 548, 2, 30, minimum=24, bold=True, color=theme['ink'])
            summary_end = paragraph(area, item['summary'], x, title_end+45, 548, 4, 23, minimum=20, color=theme['ink'])
            impact_end = paragraph(area, item['impact'], x, summary_end+44, 548, 3, 20, minimum=18, color=theme['muted'])
            source_link(area, item, x, impact_end+37, 548, theme)
        return
    row = 153
    for index, item in enumerate(selected):
        y = 172 + row*index
        area = group(page, f'short-story-{index+1}', (54, y, 1166, row-8))
        rect(area, 54, y, 1166, 1.5, theme['accent'])
        paragraph(area, item['title'], 54, y+35, 1125, 1, 24, minimum=20, bold=True, color=theme['ink'])
        end = paragraph(area, item['summary'] + '\n' + item['impact'], 55, y+65, 1125,
                        3, 20, minimum=17, color=theme['muted'])
        source_link(area, item, 54, min(y+row-13, end+25), 1090, theme)


def write_slide(project, brief, items, plan, number, total, assets, theme):
    selected = [items[index-1] for index in plan['items']]
    layout = plan['layout']
    page = canvas(number, total, theme, 'content')
    item = selected[0]
    title = plan.get('title') or ('几条简讯' if layout == 'briefs' else item['title'])
    heading(page, title, '' if layout == 'briefs' else item.get('topic', ''), theme)
    if layout == 'briefs':
        write_briefs(page, selected, theme)
    else:
        picture = item.get('visual')
        width = 620 if picture else 1168
        if layout == 'photo':
            write_photo(page, item, project, assets, number, theme, 54, 166, 669, 440)
            story = group(page, 'picture-context', (760, 170, 449, 450))
            end = paragraph(story, item['summary'], 760, 204, 448, 7, 26, minimum=22, color=theme['ink'])
            paragraph(story, item['impact'], 760, end+55, 448, 4, 22, minimum=19, color=theme['muted'])
        else:
            if picture:
                write_photo(page, item, project, assets, number, theme, 702, 174, 518, 389)
            if layout == 'metrics':
                write_metrics(page, item, width, theme)
            elif layout == 'comparison':
                write_evidence(page, item['evidence'], 54, 176, width, theme)
                story_text(page, item, 54, 250+48*len(item['evidence']), width, theme)
            elif layout == 'timeline':
                write_timeline(page, item, width, theme, bool(picture))
            else:
                story_text(page, item, 54, 229, 1020, theme, large=True)
        source = group(page, 'linked-source', (54, 660, 1030, 37))
        source_link(source, item, 54, 690, 1020, theme)
    stem = f'{number:02d}_{layout}'
    ElementTree(page).write(project/'svg_output'/(stem+'.svg'), encoding='unicode')
    notes = []
    for story in selected:
        notes.append(f"{story['title']}\n{story['source']}\n{story['url']}")
        if story.get('visual'):
            picture = story['visual']
            notes.append(picture['credit'] + ('\n'+picture['url'] if picture.get('url') else ''))
    (project/'notes'/(stem+'.md')).write_text('\n\n'.join(notes), encoding='utf-8')


def apply_platform_typeface(deck, font=None):
    target_font = (font or FONT).strip()
    if not target_font or target_font == 'Microsoft YaHei':
        return
    if any(ch in target_font for ch in ('"', "'", '<', '>', '&', '\n', '\r')):
        raise ValueError(f'Unsupported typeface name: {target_font!r}')
    # PPT Master normalizes PingFang SC / Noto Sans CJK SC to Microsoft YaHei during export.
    # Restore the platform-appropriate installed CJK face (PingFang SC on macOS, Noto Sans CJK SC on Linux).
    replacement = f'typeface="{target_font}"'.encode('utf-8')
    styled = deck.with_name('styled.pptx')
    with ZipFile(deck) as source, ZipFile(styled, 'w') as target:
        for part in source.infolist():
            data = source.read(part.filename)
            if (part.filename.startswith('ppt/theme/') and part.filename.endswith('.xml')
                    or re.fullmatch(r'ppt/slides/slide\d+\.xml', part.filename)):
                data = data.replace(b'typeface="Microsoft YaHei"', replacement)
            target.writestr(part, data)
    styled.replace(deck)


def use_macos_typeface(deck):
    """Backward-compatible wrapper applying the active platform's CJK typeface."""
    apply_platform_typeface(deck)


def find_executable(explicit, env_key, candidates):
    if explicit:
        path = Path(explicit).expanduser()
        if path.is_file():
            return str(path)
        found = shutil.which(str(explicit))
        if found:
            return found
    env_val = (os.environ.get(env_key) or '').strip()
    if env_val:
        path = Path(env_val).expanduser()
        if path.is_file():
            return str(path)
        found = shutil.which(env_val)
        if found:
            return found
    for candidate in candidates:
        if os.path.sep in candidate:
            path = Path(candidate).expanduser()
            if path.is_file():
                return str(path)
        else:
            found = shutil.which(candidate)
            if found:
                return found
    return None


def render_previews(deck, preview_dir, *, soffice_bin=None, pdftoppm_bin=None, dpi=150):
    soffice = find_executable(
        soffice_bin,
        'AEXUS_SOFFICE_BIN',
        (
            'soffice',
            'libreoffice',
            '~/.local/bin/soffice',
            '/home/djf/develop/aexus-tools/bin/soffice',
            '/opt/homebrew/bin/soffice',
            '/Applications/LibreOffice.app/Contents/MacOS/soffice',
        ),
    )
    if not soffice:
        raise RuntimeError('LibreOffice (soffice) was not found for slide preview rendering')
    pdftoppm = find_executable(
        pdftoppm_bin,
        'AEXUS_PDFTOPPM_BIN',
        ('pdftoppm', '/opt/homebrew/bin/pdftoppm', '/usr/bin/pdftoppm'),
    )
    if not pdftoppm:
        raise RuntimeError('pdftoppm was not found for slide preview rendering')
    preview_dir.mkdir(parents=True, exist_ok=True)
    for stale in preview_dir.glob('slide-*.png'):
        stale.unlink()
    with tempfile.TemporaryDirectory(prefix='lo-profile-') as profile_dir:
        profile_uri = Path(profile_dir).resolve().as_uri()
        subprocess.run(
            [
                soffice,
                '--headless',
                '--nologo',
                '--nodefault',
                '--nolockcheck',
                '--norestore',
                f'-env:UserInstallation={profile_uri}',
                '--convert-to',
                'pdf',
                '--outdir',
                str(preview_dir),
                str(deck),
            ],
            check=True,
        )
    pdf_path = preview_dir / f'{deck.stem}.pdf'
    if not pdf_path.is_file():
        raise RuntimeError(f'Expected preview PDF was not generated: {pdf_path}')
    subprocess.run(
        [pdftoppm, '-png', '-r', str(dpi), str(pdf_path), str(preview_dir / 'slide')],
        check=True,
    )
    return sorted(preview_dir.glob('slide-*.png'))


def main():
    global FONT
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('brief', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('--ppt-master', type=Path, required=True)
    parser.add_argument('--font', help='Override CJK font family (defaults to PingFang SC on macOS, Noto Sans CJK SC on Linux)')
    parser.add_argument('--preview-dir', type=Path, help='Optional workspace directory for LibreOffice PDF + PNG slide previews')
    parser.add_argument('--soffice', help='Optional path to soffice/libreoffice executable for --preview-dir')
    args = parser.parse_args()
    if args.font and args.font.strip():
        FONT = args.font.strip()
    workspace, input_file, output = Path.cwd().resolve(), args.brief.resolve(), args.output.resolve()
    if not input_file.is_relative_to(workspace) or not output.is_relative_to(workspace) or output.suffix.lower() != '.pptx':
        parser.error('the brief and .pptx output must be inside the current employee workspace')
    preview_dir = None
    if args.preview_dir is not None:
        preview_dir = args.preview_dir.resolve()
        if not preview_dir.is_relative_to(workspace):
            parser.error('--preview-dir must be inside the current employee workspace')
    scripts = args.ppt_master.resolve() / 'skills' / 'ppt-master' / 'scripts'
    if not (scripts / 'svg_to_pptx.py').is_file():
        parser.error('--ppt-master must point to the installed PPT Master repository')
    brief = json.loads(input_file.read_text(encoding='utf-8'))
    items = validate_brief(brief)
    plans = page_plan(brief, items)
    theme_name, theme = edition_theme(brief, plans)
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='briefing-ppt-', dir=output.parent) as staged:
        project = Path(staged)
        for name in ('svg_output', 'images', 'notes'):
            (project / name).mkdir()
        write_cover(project, brief, items, plans, theme_name, theme)
        for number, plan in enumerate(plans, start=2):
            write_slide(project, brief, items, plan, number, len(plans)+1, input_file.parent, theme)
        deck = project / 'news.pptx'
        cli = [sys.executable]
        subprocess.run(cli + [str(scripts/'compact_svg_styles.py'), str(project/'svg_output'), '--inplace'], check=True)
        subprocess.run(cli + [str(scripts/'stamp_native_fallbacks.py'), str(project/'svg_output'), '--write'], check=True)
        quality_checker = scripts / 'svg_quality_checker.py'
        if quality_checker.is_file():
            subprocess.run(
                cli + [str(quality_checker), str(project), '--quick-generate', '--canonical-authoring', '--stage', 'final', '--json'],
                check=True,
            )
        note_flag = '--with-notes' if items else '--no-notes'
        subprocess.run(cli + [str(scripts/'svg_to_pptx.py'), str(project), '--quick-generate', note_flag,
                              '--native-charts-and-tables', '--no-animations', '-o', str(deck)], check=True)
        apply_platform_typeface(deck, FONT)
        deck.replace(output)
        if preview_dir is not None:
            render_previews(output, preview_dir, soffice_bin=args.soffice)
        print(output)


if __name__ == '__main__':
    main()
