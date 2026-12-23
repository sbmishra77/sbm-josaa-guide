import json

DATA_PATH = r"C:\JEE-College-Predictor\Data\data_2026_cleaned.json"


def load_data(path=DATA_PATH):
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def predict_colleges(
    data,
    rank,
    round_num=None,
    quota=None,
    seat_type=None,
    gender=None,
    margin=5000,
    limit=15,
):
    safe = []
    target_reach = []

    for row in data:
        if round_num is not None and row.get("round") != round_num:
            continue
        if quota and row.get("quota", "").lower() != quota.lower():
            continue
        if seat_type and row.get("seat_type", "").lower() != seat_type.lower():
            continue
        if gender and row.get("gender", "").lower() != gender.lower():
            continue

        orank = row.get("opening_rank")
        crank = row.get("closing_rank")
        if crank is None:
            continue

        if orank is not None and orank > crank:
            low_r, high_r = crank, orank
        else:
            low_r, high_r = orank, crank

        item = {
            **row,
            "effective_opening": low_r,
            "effective_closing": high_r,
        }

        if rank <= high_r:
            item["tag"] = "Safe"
            safe.append(item)
        elif rank <= high_r + margin:
            item["tag"] = "Target/Reach"
            target_reach.append(item)

    safe.sort(key=lambda x: (-x["effective_closing"], x["institute"], x["program"]))
    target_reach.sort(key=lambda x: (x["effective_closing"], x["institute"], x["program"]))

    return {
        "safe": safe[:limit],
        "target_reach": target_reach[:limit],
        "total_safe": len(safe),
        "total_target_reach": len(target_reach),
    }


def print_section(title, items):
    print(f"\n=== {title} ===")
    if not items:
        print("कोई विकल्प नहीं मिला।")
        return
    for m in items:
        print(
            f"[{m['tag']}] R{m['round']} | {m['institute']} | {m['program']} "
            f"| OR:{m['effective_opening']} CR:{m['effective_closing']}"
        )


if __name__ == "__main__":
    data = load_data()
    res = predict_colleges(
        data,
        rank=25000,
        round_num=5,
        quota="OS",
        seat_type="OPEN",
        gender="Gender-Neutral",
        margin=5000,
        limit=15,
    )
    print(f"कुल Safe: {res['total_safe']} | कुल Target/Reach: {res['total_target_reach']}")
    print_section("SAFE (आपकी रैंक से ज़्यादा या बराबर Closing Rank)", res["safe"])
    print_section("TARGET / REACH (मार्जिन के अंदर)", res["target_reach"])
