#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
订单毛利汇总表自动化 - XLSX 读写层

职责边界（重要）：
  本脚本只做"表格文件的机械读写"，不做任何业务判断。
  业务规则（匹配、大类、备注截取等）全部在 Node 侧实现。

命令：
  auto   --file F --out J     识别 F 属于四类文件中的哪一类，并抽取结构化的原始数据
  write  --source S --plan P --out O   按 plan 把数据写进 S 的副本 O

之所以用 Python/openpyxl 而不是纯 Node：
  目标表里存在 9201 个共享公式 + 1867 个数组公式，ExcelJS 读取时会直接抛异常，
  且无法可靠保留条件格式与数组公式。openpyxl 在本表上往返无损（已验证）。
"""

import argparse
import copy
import datetime
import json
import os
import re
import sys
import traceback

import openpyxl
from openpyxl.comments import Comment
from openpyxl.styles import PatternFill
from openpyxl.utils import get_column_letter, column_index_from_string

# ----------------------------------------------------------------------------
# 单元格值编解码
# ----------------------------------------------------------------------------

def encode(v):
    """把 openpyxl 的值转成 JSON 安全的编码。"""
    if v is None:
        return None
    if isinstance(v, bool):
        return {"t": "b", "v": v}
    if isinstance(v, (int, float)):
        return {"t": "n", "v": float(v)}
    if isinstance(v, datetime.datetime):
        return {"t": "d", "v": v.strftime("%Y-%m-%d")}
    if isinstance(v, datetime.date):
        return {"t": "d", "v": v.strftime("%Y-%m-%d")}
    if isinstance(v, datetime.time):
        return {"t": "s", "v": v.strftime("%H:%M:%S")}
    s = str(v)
    return {"t": "s", "v": s}


def plain(v):
    """给 Python 内部用的简化取值：日期 -> 'YYYY-MM-DD'，其余原样。"""
    if isinstance(v, (datetime.datetime, datetime.date)):
        return v.strftime("%Y-%m-%d")
    return v


def truthy(v):
    if v is None:
        return False
    if isinstance(v, str):
        return v.strip() != ""
    return True


def text_of(v):
    if v is None:
        return ""
    if isinstance(v, (datetime.datetime, datetime.date)):
        return v.strftime("%Y-%m-%d")
    if isinstance(v, float) and v.is_integer():
        return str(int(v))
    return str(v).strip()


# ----------------------------------------------------------------------------
# 通用工具
# ----------------------------------------------------------------------------

def actual_max_row(ws):
    """真实存在单元格的最大行号（避开 1048576 这种格式化空行）。"""
    try:
        if ws._cells:
            return max(c.row for c in ws._cells.values())
    except Exception:
        pass
    return min(ws.max_row or 1, 5000)


def grid(ws, max_row, max_col):
    """读取一个矩形区域，返回 [[encode(cell), ...], ...]"""
    out = []
    for r in range(1, max_row + 1):
        line = []
        for c in range(1, max_col + 1):
            try:
                line.append(encode(ws.cell(row=r, column=c).value))
            except Exception:
                line.append(None)
        out.append(line)
    return out


def find_row_with(ws, needles, max_scan=40, max_col=40):
    """在前 max_scan 行里找同时包含全部 needle 的行号。"""
    limit = min(actual_max_row(ws), max_scan)
    for r in range(1, limit + 1):
        vals = [text_of(ws.cell(row=r, column=c).value) for c in range(1, max_col + 1)]
        if all(any(n in v for v in vals) for n in needles):
            return r, vals
    return None, None


def year_sheet_names(wb):
    """年度工作表：名字形如 2026年 / 2026年 (带空格)。"""
    out = []
    for ws in wb.worksheets:
        name = ws.title.strip()
        if re.match(r"^(19|20)\d{2}年$", name):
            out.append(ws.title)
    return out


# ----------------------------------------------------------------------------
# 1) 业务下单合同
# ----------------------------------------------------------------------------

def parse_contract(path):
    wb = openpyxl.load_workbook(path, data_only=True, read_only=False)
    best = None
    for ws in wb.worksheets:
        maxr = min(actual_max_row(ws), 120)
        g = grid(ws, maxr, 20)
        flat = [c["v"] if c else "" for row in g for c in row]
        has_no = any(v and "有旭货号" in str(v) for v in flat)
        has_ord = any(v and "有旭定单号" in str(v) for v in flat)
        score = (2 if has_no else 0) + (2 if has_ord else 0)
        if best is None or score > best[0]:
            best = (score, ws.title, g)
    if best is None:
        raise SystemExit("合同文件里找不到工作表")
    return {"sheet": best[1], "grid": best[2]}


# ----------------------------------------------------------------------------
# 2) 给财务的核价单
# ----------------------------------------------------------------------------

MATERIAL_KEYS = ("材料总成本", "物料总成本", "材料成本", "物料成本")


def _num_at(ws, row, cols):
    for c in cols:
        if not c:
            continue
        v = ws.cell(row=row, column=c).value
        if isinstance(v, (int, float)) and not isinstance(v, bool):
            return float(v)
    return None


def _power_of(text):
    """'150W±10%' / 'ZG150W' / '150W' -> 150"""
    t = str(text or "")
    m = re.search(r"(\d{2,4})\s*[Ww](?![A-Za-z])", t)
    if m:
        return int(m.group(1))
    return None


def _pricing_summary_models(ws):
    """老格式：『汇总』页，一格『成品型号』对应一行。"""
    maxr = min(actual_max_row(ws), 400)
    maxc = min(ws.max_column or 20, 30)
    cols = {}
    header_rows = []
    for r in range(1, min(maxr, 15) + 1):
        for c in range(1, maxc + 1):
            v = text_of(ws.cell(row=r, column=c).value)
            if not v:
                continue
            if v == "成品型号" and "code" not in cols:
                cols["code"] = c
                header_rows.append(r)
            elif v == "描述" and "desc" not in cols:
                cols["desc"] = c
                header_rows.append(r)
            elif any(k == v for k in MATERIAL_KEYS) and "material" not in cols:
                cols["material"] = c
                header_rows.append(r)
            elif v == "装配费" and "assembly" not in cols:
                cols["assembly"] = c
                header_rows.append(r)
    if "code" not in cols or "material" not in cols:
        return []
    start = max(header_rows) + 1 if header_rows else 2
    models = []
    for r in range(start, maxr + 1):
        raw = text_of(ws.cell(row=r, column=cols["code"]).value)
        if not raw:
            continue
        mat = ws.cell(row=r, column=cols["material"]).value
        asm = ws.cell(row=r, column=cols["assembly"]).value if cols.get("assembly") else None
        if not isinstance(mat, (int, float)):
            continue
        models.append({
            "row": r,
            "raw": raw,
            "codes": [x for x in re.split(r"[\s,，/]+", raw) if x],
            "desc": text_of(ws.cell(row=r, column=cols.get("desc", 0)).value) if cols.get("desc") else "",
            "material": float(mat),
            "assembly": float(asm) if isinstance(asm, (int, float)) else None,
            "power": _power_of(raw),
        })
    return models


def _pricing_costing_model(ws):
    """
    新格式：一张成本表 = 一个功率型号，没有『成品型号』列。
    取数口径（与表内毛利公式一致）：
      材料 = 物料明细最后一行的『合计总价』（按最新报价的总价）
      装配费 = 『装配费』行的『合计总价』
    """
    maxr = min(actual_max_row(ws), 800)
    if maxr < 6:
        return None

    header, cols = None, {}
    for r in range(1, 10):
        found = {}
        for c in range(1, 16):
            v = text_of(ws.cell(row=r, column=c).value).replace("\n", "")
            if not v:
                continue
            if v == "基础单价":
                found["base_price"] = c
            elif v == "基础总价":
                found["base_total"] = c
            elif v.startswith("最新单价"):
                found["latest_price"] = c
            elif v == "合计总价":
                found["total"] = c
        if "base_price" in found and "total" in found:
            header, cols = r, found
            break
    if header is None:
        return None

    asm_row = None
    for r in range(header + 1, maxr + 1):
        for c in range(1, 6):
            if "装配费" in text_of(ws.cell(row=r, column=c).value):
                asm_row = r
                break
        if asm_row:
            break
    if asm_row is None:
        return None

    asm = _num_at(ws, asm_row, [cols.get("total"), cols.get("base_total"), cols.get("latest_price")])

    mat, mat_row = None, None
    floor = max(header, asm_row - 15)
    for r in range(asm_row - 1, floor - 1, -1):
        if text_of(ws.cell(row=r, column=4).value):  # D 列有文字 = 费用行，跳过
            continue
        v = _num_at(ws, r, [cols.get("total"), cols.get("base_total")])
        if v is not None:
            mat, mat_row = v, r
            break
    if mat is None:
        return None

    title = text_of(ws.cell(row=1, column=1).value)
    first_stage = ""
    for r in range(header + 1, min(header + 8, maxr) + 1):
        if "阶" in text_of(ws.cell(row=r, column=2).value):
            first_stage = text_of(ws.cell(row=r, column=4).value)
            break
    # 用料名再兜一层（第 0 阶通常就是整灯型号）
    if not first_stage:
        first_stage = text_of(ws.cell(row=header + 1, column=4).value)

    keys = []
    for k in (ws.title,
              (title.split()[0] if title else ""),
              (first_stage.split()[0] if first_stage else "")):
        k = text_of(k)
        if not k:
            continue
        keys.append(k)
        if "-" in k:
            keys.append(k.replace("-", ""))
    uniq = []
    for k in keys:
        if k not in uniq:
            uniq.append(k)

    return {
        "row": 1,
        "raw": title or ws.title,
        "codes": uniq,
        "desc": title,
        "material": mat,
        "assembly": asm,
        "power": _power_of(title) or _power_of(ws.title) or _power_of(first_stage),
        "sheet": ws.title,
        "code_less": True,
    }


def parse_pricing(path):
    wb = openpyxl.load_workbook(path, data_only=True, read_only=False)
    sheets = [w.title for w in wb.worksheets]

    # 老格式：有『汇总』页
    for ws in wb.worksheets:
        if "汇总" in ws.title:
            models = _pricing_summary_models(ws)
            if models:
                return {"sheet": ws.title, "models": models, "sheets": sheets, "format": "summary"}

    # 新格式：一张成本表一页
    models = []
    for ws in wb.worksheets:
        m = _pricing_costing_model(ws)
        if m:
            models.append(m)
    if not models:
        raise SystemExit(
            "核价单里既找不到『汇总 + 成品型号』页，也找不到含『基础单价 / 合计总价 / 装配费』的成本表")
    return {"sheet": "(按页)", "models": models, "sheets": sheets, "format": "costing"}


# ----------------------------------------------------------------------------
# 3) PMC 维护数据
# ----------------------------------------------------------------------------

def year_hint(name):
    s = name.strip()
    m = re.search(r"(19|20)(\d{2})", s)
    if m:
        return int(m.group(2))
    m = re.match(r"^(\d{2})[年月PW]", s)
    if m:
        return int(m.group(1))
    m = re.match(r"^W(\d{2})$", s)
    if m:
        return None
    return None


def parse_pmc(path):
    wb = openpyxl.load_workbook(path, data_only=True, read_only=True)
    sheets = []
    for ws in wb.worksheets:
        name = ws.title
        cap = min(ws.max_row or 0, 2500)
        if cap < 3:
            continue
        rows = []
        header = None
        idx = {}
        for i, row in enumerate(ws.iter_rows(min_row=1, max_row=cap, max_col=40, values_only=True), start=1):
            if header is None:
                vals = [text_of(v) for v in row]
                if any(v in ("订单号", "有旭定单号") for v in vals) and any(v in ("描述", "成品名称") for v in vals):
                    header = i
                    for c, v in enumerate(vals):
                        if v == "订单号" and "order" not in idx:
                            idx["order"] = c
                        elif v in ("描述", "成品名称") and "desc" not in idx:
                            idx["desc"] = c
                        elif v in ("客户", "客户简称") and "customer" not in idx:
                            idx["customer"] = c
                        elif v == "成品编码" and "code" not in idx:
                            idx["code"] = c
                        elif v in ("订单数", "订单数量") and "qty" not in idx:
                            idx["qty"] = c
                        elif v in ("接单日期", "下单日期") and "date" not in idx:
                            idx["date"] = c
                continue
            o = row[idx["order"]] if idx["order"] < len(row) else None
            d = row[idx["desc"]] if idx["desc"] < len(row) else None
            if not truthy(o) or not truthy(d):
                continue
            rows.append({
                "order": text_of(o),
                "desc": text_of(d),
                "customer": text_of(row[idx["customer"]]) if "customer" in idx and idx["customer"] < len(row) else "",
                "code": text_of(row[idx["code"]]) if "code" in idx and idx["code"] < len(row) else "",
                "qty": plain(row[idx["qty"]]) if "qty" in idx and idx["qty"] < len(row) else None,
                "date": plain(row[idx["date"]]) if "date" in idx and idx["date"] < len(row) else None,
            })
        if header is not None and rows:
            sheets.append({
                "name": name,
                "year": year_hint(name),
                "headerRow": header,
                "count": len(rows),
                "rows": rows,
            })
    wb.close()
    if not sheets:
        raise SystemExit("PMC文件里找不到同时含『订单号』和『描述』表头的工作表")
    return {"sheets": sheets}


# ----------------------------------------------------------------------------
# 4) 汇总表（模板 / 历史汇总表）
# ----------------------------------------------------------------------------

EXPECTED_HEADER = {
    "A": "接单时间", "B": "订单号", "C": "业务员", "D": "客户简称", "E": "客户代码",
    "F": "大类", "G": "生产订单名称", "H": "品名", "I": "数量", "J": "单价",
    "Q": "单位材料", "V": "BOM装配费", "W": "类别", "X": "备注",
}


def parse_base(path):
    wb = openpyxl.load_workbook(path, data_only=False, read_only=False)
    out = {"file": os.path.basename(path), "sheets": []}
    for name in year_sheet_names(wb):
        ws = wb[name]
        maxr = min(actual_max_row(ws), 8000)
        header = [text_of(ws.cell(row=1, column=c).value) for c in range(1, 41)]

        # 表头校验
        header_map = {}
        for col, want in EXPECTED_HEADER.items():
            got = header[column_index_from_string(col) - 1]
            header_map[col] = {"want": want, "got": got, "ok": got == want}

        # 数据末行 / 小计行
        last_data = 1
        footer = []
        for r in range(2, maxr + 1):
            i_val = ws.cell(row=r, column=9).value
            is_sub = isinstance(i_val, str) and i_val.upper().startswith("=SUBTOTAL")
            g_val = text_of(ws.cell(row=r, column=7).value)
            if is_sub or g_val == "订单小计":
                footer.append(r)
                continue
            if truthy(ws.cell(row=r, column=2).value):
                last_data = r
            elif truthy(ws.cell(row=r, column=8).value) and r < (min(footer) if footer else 10 ** 9):
                last_data = r

        # 小计行下方紧跟着的辅助行（例如 T1241 = T1240-S1240）一并视为页脚
        extra = []
        if footer:
            r = max(footer) + 1
            while r <= maxr and r <= max(footer) + 3:
                has_formula = any(
                    isinstance(ws.cell(row=r, column=c).value, str)
                    and str(ws.cell(row=r, column=c).value).startswith("=")
                    for c in range(1, 21)
                )
                if has_formula:
                    extra.append(r)
                    r += 1
                else:
                    break
            footer = sorted(set(footer + extra))

        # 小计公式里的区间末行（例如 I2:I1239 的 1239）
        subtotal_end = None
        for r in footer:
            for c in range(1, 21):
                v = ws.cell(row=r, column=c).value
                if isinstance(v, str) and "SUBTOTAL" in v.upper():
                    m = re.search(r"\$?[A-Z]{1,2}\$?2:\$?[A-Z]{1,2}\$?(\d+)", v)
                    if m:
                        subtotal_end = int(m.group(1))
                        break
            if subtotal_end:
                break

        # 已有数据行明细（用于去重 / 补齐 / 差异检测）
        def _plainnum(v):
            return float(v) if isinstance(v, (int, float)) and not isinstance(v, bool) else None

        rows = []
        for r in range(2, last_data + 1):
            b = text_of(ws.cell(row=r, column=2).value)
            h = text_of(ws.cell(row=r, column=8).value)
            if not b and not h:
                continue
            rows.append({
                "row": r,
                "B": b,
                "H": h,
                "G": text_of(ws.cell(row=r, column=7).value),
                "X": text_of(ws.cell(row=r, column=24).value),
                "Q": _plainnum(ws.cell(row=r, column=17).value),
                "V": _plainnum(ws.cell(row=r, column=22).value),
                "I": _plainnum(ws.cell(row=r, column=9).value),
                "J": _plainnum(ws.cell(row=r, column=10).value),
            })
        orders = [x["B"] for x in rows if x["B"]]

        # 数据区的合并单元格（只看 A..X）
        merges = []
        for rng in ws.merged_cells.ranges:
            if rng.min_row >= 2 and rng.min_row <= max(last_data, 2) and rng.min_col <= 24:
                merges.append(str(rng))

        # 公式样板行：取第 2 行（模板固定有全套公式）
        formulas = {}
        exemplar = 2
        for c in range(1, 38):
            cell = ws.cell(row=exemplar, column=c)
            v = cell.value
            if v is None:
                continue
            txt = None
            if isinstance(v, str) and v.startswith("="):
                txt = v
            elif hasattr(v, "text"):  # ArrayFormula
                txt = v.text if v.text.startswith("=") else "=" + v.text
            if txt:
                formulas[get_column_letter(c)] = txt

        out["sheets"].append({
            "name": name,
            "year": int(name.strip()[:4]),
            "maxRow": maxr,
            "lastDataRow": last_data,
            "footerRows": footer,
            "subtotalEnd": subtotal_end,
            "header": header,
            "headerMap": header_map,
            "orders": orders,
            "rows": rows,
            "merges": merges,
            "formulas": formulas,
            "exemplarRow": exemplar,
            "autoFilter": ws.auto_filter.ref or "",
        })
    # 已有的导入记录（追加模式下继续往下写）
    log_rows = []
    if "导入记录" in wb.sheetnames:
        lws = wb["导入记录"]
        for r in range(1, min(actual_max_row(lws), 6000) + 1):
            vals = [text_of(lws.cell(row=r, column=c).value) for c in range(1, 10)]
            if any(vals):
                log_rows.append(vals)
    out["logRows"] = log_rows

    wb.close()
    return out


# ----------------------------------------------------------------------------
# auto：识别类型 + 抽取
# ----------------------------------------------------------------------------

def signature(path):
    """轻量签名：只读表名和前几行，用来判定文件类型。"""
    try:
        wb = openpyxl.load_workbook(path, data_only=True, read_only=True)
    except Exception as e:
        return {"error": str(e)}
    sig = {"sheets": [], "contract": 0, "pricing": 0, "pmc": 0, "summary": 0}
    for ws in wb.worksheets:
        name = ws.title
        sig["sheets"].append(name)
        if re.match(r"^(19|20)\d{2}年$", name.strip()):
            head = [text_of(v) for v in next(ws.iter_rows(min_row=1, max_row=1, max_col=30, values_only=True), [])]
            if "接单时间" in head and "订单号" in head:
                sig["summary"] += 1
                continue
        cap = min(ws.max_row or 0, 12)
        if cap < 2:
            continue
        vals = []
        for row in ws.iter_rows(min_row=1, max_row=cap, max_col=40, values_only=True):
            vals.extend(text_of(v) for v in row)
        joined = "|".join(vals)
        if any(k in joined for k in ("有旭货号", "有旭定单号", "工厂货号", "工厂订单号")):
            sig["contract"] += 1
        if "成品型号" in joined or ("基础单价" in joined and "合计总价" in joined):
            sig["pricing"] += 1
        if "订单号" in joined and "描述" in joined and "成品编码" in joined:
            sig["pmc"] += 1
    wb.close()
    return sig


def cmd_auto(args):
    path = args.file
    sig = signature(path)
    scores = {k: sig.get(k, 0) for k in ("contract", "pricing", "pmc", "summary")}
    kind = max(scores, key=scores.get)
    if scores[kind] <= 0:
        kind = "unknown"
    data = {}
    if kind == "contract":
        data = parse_contract(path)
    elif kind == "pricing":
        data = parse_pricing(path)
    elif kind == "pmc":
        data = parse_pmc(path)
    elif kind == "summary":
        data = parse_base(path)
    payload = {"file": os.path.basename(path), "kind": kind, "scores": scores, "signature": sig, "data": data}
    with open(args.out, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False)
    print(json.dumps({"ok": True, "kind": kind, "scores": scores}, ensure_ascii=False))


# ----------------------------------------------------------------------------
# write
# ----------------------------------------------------------------------------

WARN_FILL = PatternFill(start_color="FFFFF2CC", end_color="FFFFF2CC", fill_type="solid")
ERR_FILL = PatternFill(start_color="FFFFC7CE", end_color="FFFFC7CE", fill_type="solid")


def copy_style(src, dst):
    dst.font = copy.copy(src.font)
    dst.fill = copy.copy(src.fill)
    dst.border = copy.copy(src.border)
    dst.alignment = copy.copy(src.alignment)
    dst.number_format = src.number_format
    dst.protection = copy.copy(src.protection)


def shift_row(ws, src_row, dst_row, max_col=40):
    for c in range(1, max_col + 1):
        s = ws.cell(row=src_row, column=c)
        d = ws.cell(row=dst_row, column=c)
        copy_style(s, d)
        d.value = s.value
        s.value = None
    sh = ws.row_dimensions[src_row].height
    if sh:
        ws.row_dimensions[dst_row].height = sh


REF_RE = re.compile(r"(\$?)([A-Z]{1,2})(\$?)(\d+)")


def remap_rows_in_formula(formula, mapping):
    if not isinstance(formula, str) or not formula.startswith("="):
        return formula

    def repl(m):
        col_abs, col, row_abs, row = m.group(1), m.group(2), m.group(3), m.group(4)
        r = int(row)
        if r in mapping:
            return f"{col_abs}{col}{row_abs}{mapping[r]}"
        return m.group(0)

    return REF_RE.sub(repl, formula)


def fix_subtotal_end(formula, old_end, new_end):
    if not isinstance(formula, str) or "SUBTOTAL" not in formula.upper():
        return formula
    return re.sub(r":(\$?[A-Z]{1,2}\$?)%d\b" % old_end, r":\g<1>%d" % new_end, formula)


def unmerge_region(ws, min_row, max_row, min_col, max_col):
    victims = []
    for rng in list(ws.merged_cells.ranges):
        if rng.max_row < min_row or rng.min_row > max_row:
            continue
        if rng.max_col < min_col or rng.min_col > max_col:
            continue
        victims.append(str(rng))
    for v in victims:
        ws.unmerge_cells(v)
    return victims


def set_cell(ws, row, col_letter, spec, exemplar_row):
    cell = ws.cell(row=row, column=column_index_from_string(col_letter))
    if cell.row != exemplar_row and cell.has_style is False:
        for c in range(1, 40):
            copy_style(ws.cell(row=exemplar_row, column=c), ws.cell(row=row, column=c))
    t = spec.get("t")
    if t == "f":
        cell.value = spec["v"]
    elif t == "d":
        y, m, d = [int(x) for x in spec["v"].split("-")]
        cell.value = datetime.datetime(y, m, d)
    elif t == "n":
        cell.value = spec["v"]
    elif t == "b":
        cell.value = bool(spec["v"])
    elif spec.get("v") is None:
        cell.value = None
    else:
        cell.value = spec["v"]


def ensure_row_style(ws, row, exemplar_row, max_col=40):
    if ws.cell(row=row, column=1).has_style:
        return
    for c in range(1, max_col + 1):
        copy_style(ws.cell(row=exemplar_row, column=c), ws.cell(row=row, column=c))
    h = ws.row_dimensions[exemplar_row].height
    if h:
        ws.row_dimensions[row].height = h


def _decode(spec):
    t = spec.get("t")
    if t == "f":
        return spec.get("v")
    if t == "d":
        y, m, d = [int(x) for x in str(spec["v"]).split("-")]
        return datetime.datetime(y, m, d)
    if t == "n":
        return spec.get("v")
    if t == "b":
        return bool(spec.get("v"))
    return spec.get("v")


def apply_sheet_plan(wb, sp):
    sheet_name = sp["sheetName"]
    if sheet_name not in wb.sheetnames:
        raise SystemExit("目标工作簿里没有工作表：%s" % sheet_name)
    ws = wb[sheet_name]

    # --- 列序安全校验：宁可中止，也不能写错列 ---
    for col, want in EXPECTED_HEADER.items():
        got = text_of(ws.cell(row=1, column=column_index_from_string(col)).value)
        if got != want:
            raise SystemExit(
                "工作表『%s』第 1 行 %s 列应为『%s』，实际是『%s』。"
                "该表列序与工具预期不一致，已中止以免写错列。" % (sheet_name, col, want, got))

    mode = sp.get("mode", "append")
    rows = sp.get("appendRows", [])
    n = len(rows)
    start_row = int(sp["startRow"])
    end_row = (start_row + n - 1) if n else (start_row - 1)
    exemplar_row = int(sp.get("exemplarRow", 2))
    footer_rows = sorted(int(x) for x in sp.get("footerRows", []))
    subtotal_end = sp.get("subtotalEnd")

    # --- 拆除数据区里 A..X 的旧合并 ---
    clear_from = int(sp.get("clearFrom", start_row))
    clear_to = int(sp.get("clearTo", max(end_row, start_row)))
    unmerge_region(ws, 2 if mode == "generate" else clear_from,
                   max(clear_to, end_row), 1, 24)

    # --- 生成模式：先清空整片旧数据 ---
    if mode == "generate":
        for r in range(2, clear_to + 1):
            for c in range(1, 41):
                ws.cell(row=r, column=c).value = None

    # --- 小计行让位 ---
    footer_map = {}
    need_move = False
    if footer_rows:
        if mode == "generate":
            need_move = footer_rows[0] != end_row + 1
        else:
            need_move = footer_rows[0] <= end_row
    if need_move:
        delta = (end_row + 1) - footer_rows[0]
        for r in sorted(footer_rows, reverse=True):
            shift_row(ws, r, r + delta)
        footer_map = {r: r + delta for r in footer_rows}

    # --- 追加新行 ---
    for i, row in enumerate(rows):
        r = start_row + i
        ensure_row_style(ws, r, exemplar_row)
        for col, spec in row["cells"].items():
            set_cell(ws, r, col, spec, exemplar_row)
        for col, level in (row.get("highlight") or {}).items():
            cell = ws.cell(row=r, column=column_index_from_string(col))
            cell.fill = ERR_FILL if level == "error" else WARN_FILL
        for note in (row.get("notes") or []):
            ws.cell(row=r, column=column_index_from_string(note["col"])).comment = Comment(
                note["text"], "毛利汇总表工具")

    # --- 补齐：只写空格子，并把黄色标记清掉 ---
    filled = 0
    for f in sp.get("fills", []):
        r = int(f["row"])
        ensure_row_style(ws, r, exemplar_row)
        for col, spec in (f.get("cells") or {}).items():
            cell = ws.cell(row=r, column=column_index_from_string(col))
            if truthy(cell.value):
                continue  # 防御：目标已有值就不覆盖
            cell.value = _decode(spec)
            filled += 1
        for col in (f.get("resetStyle") or []):
            cell = ws.cell(row=r, column=column_index_from_string(col))
            src = ws.cell(row=exemplar_row, column=column_index_from_string(col))
            cell.fill = copy.copy(src.fill)
            cell.comment = None

    # --- 合并 ---
    for rng in sp.get("merges", []):
        try:
            ws.merge_cells(rng)
        except Exception:
            pass

    # --- 修正小计公式 ---
    if footer_map:
        touched = sorted(footer_map.values())
    else:
        touched = footer_rows
    for r in touched:
        for c in range(1, 41):
            cell = ws.cell(row=r, column=c)
            v = cell.value
            if isinstance(v, str) and v.startswith("="):
                if footer_map:
                    v = remap_rows_in_formula(v, footer_map)
                if subtotal_end is not None:
                    v = fix_subtotal_end(v, int(subtotal_end), end_row)
                cell.value = v

    # --- 清掉新小计行下方的残留行 ---
    leftover_from = (max(footer_map.values()) if footer_map else
                     (max(footer_rows) if footer_rows else end_row)) + 1
    leftover_to = int(sp.get("clearTo", 0))
    if mode == "generate" and leftover_to >= leftover_from:
        unmerge_region(ws, leftover_from, leftover_to, 1, 24)
        for r in range(leftover_from, leftover_to + 1):
            for c in range(1, 41):
                ws.cell(row=r, column=c).value = None

    # --- 清理脱敏占位符，补回小计行标题 ---
    ph = re.compile(r"^\{\{DATA_\d+\}\}$")
    for cell in list(ws._cells.values()):
        v = cell.value
        if isinstance(v, str) and ph.match(v.strip()):
            cell.value = None
    if footer_rows:
        gcell = ws.cell(row=(min(footer_map.values()) if footer_map else min(footer_rows)), column=7)
        if not truthy(gcell.value):
            gcell.value = "订单小计"

    if sp.get("autoFilter"):
        ws.auto_filter.ref = sp["autoFilter"]

    return {
        "sheet": sheet_name, "mode": mode, "rows": n,
        "startRow": start_row, "endRow": end_row,
        "fills": len(sp.get("fills", [])), "filledCells": filled,
        "footerRows": sorted(footer_map.values()) if footer_map else footer_rows,
    }


def apply_log(wb, log):
    name = "导入记录"
    if name in wb.sheetnames:
        del wb[name]
    ws = wb.create_sheet(name)
    header = log.get("header") or []
    rows = log.get("rows") or []
    for i, v in enumerate(header, start=1):
        ws.cell(row=1, column=i, value=v)
    for r, row in enumerate(rows, start=2):
        for c, v in enumerate(row, start=1):
            ws.cell(row=r, column=c, value=v)
    ws.sheet_state = "hidden"
    for c in range(1, max(len(header), 1) + 1):
        ws.column_dimensions[get_column_letter(c)].width = 24
    return {"logRows": len(rows)}


def cmd_write(args):
    plan = json.load(open(args.plan, encoding="utf-8"))
    wb = openpyxl.load_workbook(args.source, data_only=False)

    results = []
    for sp in plan.get("plans", []):
        results.append(apply_sheet_plan(wb, sp))
    if plan.get("importLog"):
        results.append({"log": apply_log(wb, plan["importLog"])})

    if plan.get("dropOtherYearSheets"):
        keep = {sp["sheetName"] for sp in plan.get("plans", [])}
        for name in list(wb.sheetnames):
            if name not in keep and re.match(r"^(19|20)\d{2}年$", name.strip()):
                del wb[name]

    wb.save(args.out)
    print(json.dumps({"ok": True, "out": args.out, "results": results}, ensure_ascii=False))


def cmd_auto_many(args):
    """一个进程批量识别/抽取多个文件，避免每个文件都启一次 Python。"""
    req = json.load(open(args.files, encoding="utf-8"))
    results = []
    for path in req.get("files", []):
        try:
            sig = signature(path)
            scores = {k: sig.get(k, 0) for k in ("contract", "pricing", "pmc", "summary")}
            kind = max(scores, key=scores.get)
            if scores[kind] <= 0:
                kind = "unknown"
            data = {}
            if kind == "contract":
                data = parse_contract(path)
            elif kind == "pricing":
                data = parse_pricing(path)
            elif kind == "pmc":
                data = parse_pmc(path)
            elif kind == "summary":
                data = parse_base(path)
            results.append({"path": path, "kind": kind, "scores": scores, "data": data})
        except Exception as e:
            results.append({"path": path, "kind": "error", "error": str(e)})
    with open(args.out, "w", encoding="utf-8") as f:
        json.dump({"results": results}, f, ensure_ascii=False)
    print(json.dumps({"ok": True, "count": len(results)}, ensure_ascii=False))


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)

    a = sub.add_parser("auto")
    a.add_argument("--file", required=True)
    a.add_argument("--out", required=True)

    m = sub.add_parser("auto-many")
    m.add_argument("--files", required=True)
    m.add_argument("--out", required=True)

    w = sub.add_parser("write")
    w.add_argument("--source", required=True)
    w.add_argument("--plan", required=True)
    w.add_argument("--out", required=True)

    args = ap.parse_args()
    try:
        if args.cmd == "auto":
            cmd_auto(args)
        elif args.cmd == "auto-many":
            cmd_auto_many(args)
        else:
            cmd_write(args)
    except SystemExit:
        raise
    except Exception:
        traceback.print_exc()
        sys.exit(2)


if __name__ == "__main__":
    main()
