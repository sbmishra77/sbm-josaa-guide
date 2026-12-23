import glob
import json
import os
import pandas as pd

folder = r"C:\JEE-College-Predictor"
excel_files = sorted(
    glob.glob(os.path.join(folder, "*.xlsx")) + glob.glob(os.path.join(folder, "*.xls"))
)

all_records = []

for file_path in excel_files:
    fname = os.path.basename(file_path)
    sheets = pd.read_excel(file_path, sheet_name=None)
    for sheet_name, df in sheets.items():
        if df.empty:
            continue
        df = df.dropna(how="all").copy()
        df["source_file"] = fname
        df["sheet_name"] = sheet_name
        records = json.loads(df.to_json(orient="records", force_ascii=False))
        all_records.extend(records)

out_path = os.path.join(folder, "data_2026_all_rounds.json")
with open(out_path, "w", encoding="utf-8") as f:
    json.dump(all_records, f, ensure_ascii=False, indent=2)

print(f"कुल फ़ाइलें: {len(excel_files)} | कुल रिकॉर्ड्स: {len(all_records)}")
print(f"सेव हो गया: {out_path}")
