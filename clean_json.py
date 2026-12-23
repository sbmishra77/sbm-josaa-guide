import json
import os
import re
from collections import Counter

input_path = r"C:\JEE-College-Predictor\data_2026_all_rounds.json"
output_dir = r"C:\JEE-College-Predictor\Data"
output_path = os.path.join(output_dir, "data_2026_cleaned.json")

os.makedirs(output_dir, exist_ok=True)


def clean_text(val):
    if val is None:
        return ""
    s = str(val).strip()
    return re.sub(r"\s+", " ", s)


def parse_rank(val):
    if val is None or val == "":
        return None
    if isinstance(val, bool):
        return None
    if isinstance(val, (int, float)):
        return int(val) if val == val else None
    s = str(val).strip().replace(",", "")
    if s.isdigit():
        return int(s)
    m = re.search(r"\d+", s)
    return int(m.group(0)) if m else None


def parse_round(val, source_file=""):
    s = clean_text(val)
    m = re.search(r"\d+", s)
    if m:
        return int(m.group(0))
    m_file = re.search(r"[Rr](\d+)", source_file)
    return int(m_file.group(1)) if m_file else None


with open(input_path, "r", encoding="utf-8") as f:
    raw_records = json.load(f)

cleaned = []
dropped_missing = 0
rank_issues = 0
round_counts = Counter()

for row in raw_records:
    institute = clean_text(row.get("Institute"))
    program = clean_text(row.get("Academic Program Name"))
    quota = clean_text(row.get("Quota"))
    seat_type = clean_text(row.get("Seat Type"))
    gender = clean_text(row.get("Gender"))
    source_file = clean_text(row.get("source_file"))
    sheet_name = clean_text(row.get("sheet_name"))

    round_num = parse_round(row.get("ROUND"), source_file)
    opening_rank = parse_rank(row.get("Opening Rank"))
    closing_rank = parse_rank(row.get("Closing Rank"))

    if not institute or not program or closing_rank is None:
        dropped_missing += 1
        continue

    if opening_rank is None or opening_rank > closing_rank:
        rank_issues += 1

    cleaned.append(
        {
            "round": round_num,
            "institute": institute,
            "program": program,
            "quota": quota,
            "seat_type": seat_type,
            "gender": gender,
            "opening_rank": opening_rank,
            "closing_rank": closing_rank,
            "source_file": source_file,
            "sheet_name": sheet_name,
        }
    )
    round_counts[round_num] += 1

# डुप्लिकेट हटाएं (यदि एक ही राउंड/कोटा/सीट/जेंडर की हूबहू एंट्री हो)
deduped = []
seen = set()
duplicates = 0

for rec in cleaned:
    key = (
        rec["round"],
        rec["institute"],
        rec["program"],
        rec["quota"],
        rec["seat_type"],
        rec["gender"],
        rec["opening_rank"],
        rec["closing_rank"],
    )
    if key in seen:
        duplicates += 1
        continue
    seen.add(key)
    deduped.append(rec)

with open(output_path, "w", encoding="utf-8") as f:
    json.dump(deduped, f, ensure_ascii=False, indent=2)

print(f"मूल रिकॉर्ड्स: {len(raw_records)}")
print(f"हटाए गए (अधूरे): {dropped_missing}")
print(f"हटाए गए (डुप्लिकेट): {duplicates}")
print(f"रैंक जाँच/चेतावनी (Opening > Closing या खाली): {rank_issues}")
print(f"अंतिम साफ़ रिकॉर्ड्स: {len(deduped)}")
print("राउंड अनुसार गिनती:", dict(sorted(round_counts.items(), key=lambda x: (x[0] is None, x[0]))))
print(f"सेव हो गया: {output_path}")
