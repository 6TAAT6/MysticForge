"""内置中文目录的一次性升级：只替换可确认未编辑的旧版字段。"""
import copy
import hashlib
import json


PROMPT_CATALOG_VERSION = 1
# 签名来自随应用发布的 v2.1 原始十项，运行时不读取用户文件或审计目录。
_LEGACY_FIELD_SIGNATURES = {
    "builtin_md_1": {
        "name": "76ad8a892b0096fb390618133911bc1c5db530542a976eb57cbb7ca0f7f7279b",
        "category": "ffe570db014247942a4478b8dad8110ac8102f64f8e62ae9839d69e56381da61",
        "scene": "144ab5117d9f2673adba449c34d42a6dffacb870e4a6040839598a61fbe6c83f",
        "positive": "dcffcf370f9fb8a4aab51e3bb51cc2a982885cd6adc558fb8ca83e03253650d9",
        "negative": "6cef8321b9cd7ae54d378f9049ee8ab678f55301e9397864d7dcbf1740779b36",
        "params": "65f5970efec9cf6cea2e46f7329b805585fb89d7c51847068e8803665a64499d"
    },
    "builtin_md_2": {
        "name": "dab71528c720d4487ff4b30686868b4d02a08fb13160baf6755e349b56c66ec8",
        "category": "a72567a397c9d61864e5a7c59aaeb1081462cd2ae69aab919a835de073dc976a",
        "scene": "16571bff25b4176bf981ff07875c680313e921c37cc09e76d6c38a7d86b5a949",
        "positive": "cc7f86461abc0d77f904e7aed00de5872278815a93b69c33ac95b8d50f09fda1",
        "negative": "1c50939b8648a95c9455a1ca9c8ec20a9c1b56d1c11b3749e8947a83f5f65d80",
        "params": "378e1662abab51819615339df4eb81c5085ba1e834cbc9812ebaf1a5ab3759c4"
    },
    "builtin_md_3": {
        "name": "b6c0dbfad836a16a417080d3107f9ca796b7e1676a028654f745f002adc50ff4",
        "category": "a72567a397c9d61864e5a7c59aaeb1081462cd2ae69aab919a835de073dc976a",
        "scene": "e5b8fd02112f37b0a5c3274076f16e69b27497e2d5cda6e239bcf9b466505918",
        "positive": "d630f30f5a09446ca5409b0142fae222b2223f6aa5c7482863a2782d2399f493",
        "negative": "aa841b83f7b9098d21286efb232783a9ed13cacc056c05ae72c788d40ad4089f",
        "params": "41d8b2975b557248aad0bf305072f094975160ea8b47a5a46239fe3dde2f68eb"
    },
    "builtin_md_4": {
        "name": "c74845c502f67382642ef9837472f64670699bc2200d5ce2322f569d5ef52106",
        "category": "ffe570db014247942a4478b8dad8110ac8102f64f8e62ae9839d69e56381da61",
        "scene": "a5ab0f2f17c21ad5fc7f8d6871fed919510deffc16301d7441a97763509f3772",
        "positive": "adbcd59e94455adb2d52b2f8620f92464915d4f5b60aa96b995569e4d0bb4a15",
        "negative": "3b7d99217b112aea77fde3c512f6c6ca05759c1e932ce4fc10cde357c6c505f8",
        "params": "957c1db30819d740489838cb3726a8e200043306253f10d8069723bdb06a1d44"
    },
    "builtin_md_5": {
        "name": "d05c317850486c4618e436742c5c1e5241386b4248a2fef8e3e9c4c3bd9dedf0",
        "category": "4511ff51bc465aa3e971448f226b75527d6921eda42386c908ef19084ad35fb6",
        "scene": "993622999f1446b193e44432f18ebbec962ec8559d37b0b987a36aefd5376c8b",
        "positive": "a1d3d309cbb6fca649993a2bbcf59383ca15e946862575e4a88c7019bbb86502",
        "negative": "691d4b5214de8a7acf01db2af004bcc49b41d893ee7486331b8d0509dc330185",
        "params": "b0b163ec1871b8dd66debb10172f2079e65bbf6cca504e8304a66505d1d82570"
    },
    "builtin_md_6": {
        "name": "2c7901b25e6010b0b1593ee2ff75dd35dff6d2efebbc7c8e5770d6e0de237c59",
        "category": "a72567a397c9d61864e5a7c59aaeb1081462cd2ae69aab919a835de073dc976a",
        "scene": "8cb6a16ff9a004e5bc017056a4d83b128906804b7bd32234f7716c18f2f8ac7e",
        "positive": "281daff8009257cbc4a09fbb504651747334d81cb6b5abde3b13165cd7c11c41",
        "negative": "a6da61ddbf00aa5e70f814c02b0bbcb13dda74a5c305290b31ee603d0ab23178",
        "params": "fa685ca690e58d1b7bfbc0bf72d3488dd027aa69439242f5e2b4f8842d0c0f77"
    },
    "builtin_md_7": {
        "name": "243d0bace5759f2818d1f8d1578b6b85e369857b0a83da88228ff91664ca8b04",
        "category": "e7a687555838752aa6296c7f24238952f94ebd95dfde2e89ace8ab29360acf88",
        "scene": "336c0b5f349a4038e7b7b4e5b484454fdf37fd398815593c5406dd024a69c1b3",
        "positive": "0d95ad40bd5c5c80477aec950277b5fd90487e34f46345e7e910a1c6cb7ae8f2",
        "negative": "975a4a295222a4856c669c9c12f484440b583ac4abb7f0bfefc0b016f6e0d11e",
        "params": "42cbe29d061992f1e506f7f256f456b74ff7f43c634cd4ec543c36e2d10f2690"
    },
    "builtin_md_8": {
        "name": "a95505eed190c45a75ab67f30c594aa62d29cae406234e3b0ecb1f3f442112e9",
        "category": "ffe570db014247942a4478b8dad8110ac8102f64f8e62ae9839d69e56381da61",
        "scene": "12741472c7da4a4fba531f562f78383be0e84773e6ddfcb1f454aac3400eb4ac",
        "positive": "1fa54ac33be67afe091ca03b4d6caf5fbcaf3a97388935e04e51215f29744bb9",
        "negative": "7d43769a4a7682a1e5fa903463e256a89036748f12f99d13933ee17411e5917b",
        "params": "90824b28d2d5f4aa04ecd06f6ff4693fff82d53c01cdf1a3d3634fde50d9fbcc"
    },
    "builtin_md_9": {
        "name": "0afebd9e8c97802aea29a539bba4110a4dc46a17fa2cf4fa5d7fd89e65008911",
        "category": "ffe570db014247942a4478b8dad8110ac8102f64f8e62ae9839d69e56381da61",
        "scene": "23e78521d73d3907e3d850796173155503e20e69f352e8a76e3aa550bf8a1792",
        "positive": "f18c767227a1941ca5d0a969ab84a2fcd5a09aa50ac3b017520771fd4718a457",
        "negative": "786a31d390dacfae51770dcf3b57d49efdbbfb6f0b20d1481e0010122917c307",
        "params": "506b1e9a0c9661c17c8203efcc733a023e76d1a1541518a59b1599354693ef67"
    },
    "builtin_md_10": {
        "name": "6ef1485ea220b81882879ed1f359006d4c6472c2ac54c246f34a070dabe0f4a2",
        "category": "26b1b25a51e693f5ebb7c68278206f977873ef5bd9637d51590ba957c4afca4c",
        "scene": "cd953a74e92cf807f0c05b7046d2e153a9868b3914f65b00741318e982304cef",
        "positive": "6f580fe4660ae54682dccb4bd0d683b3f96f6fb8c1feae3efb68ccf1337726e4",
        "negative": "9b2bda9faa684b3821df683bffa990ed074aa14555ab59038b278aa03f8e4986",
        "params": "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a"
    }
}


def _field_signature(value):
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")).hexdigest()


def upgrade_system_prompt_catalog(library, catalog, timestamp):
    """返回升级副本；版本标记确保用户删掉的旧项和新项都不会复活。"""
    version = library.get("catalog_version", 0)
    if library.get("id") != "system" or (type(version) is int and version >= PROMPT_CATALOG_VERSION):
        return library
    # 目录缺失、解析失败或发布不完整时不写版本，下一次完整读取仍可升级。
    by_id = {item.get("id"): item for item in catalog if isinstance(item, dict)}
    required = {f"builtin_md_{number}" for number in range(1, 35)}
    if len(by_id) != len(catalog) or not required.issubset(by_id) or any(
            not str(by_id[item_id].get("positive") or "").strip() for item_id in required):
        return library

    upgraded = copy.deepcopy(library)
    items = upgraded.setdefault("items", [])
    categories = [str(category.get("id")) for category in upgraded.get("categories", [])
                  if isinstance(category, dict) and category.get("id")]

    def available_category(category):
        # 不重建用户删除的分组；新增条目落入现有首组或未分类。
        return category if category in categories else (categories[0] if categories else "custom")

    for item in items:
        item_id = item.get("id")
        signatures = _LEGACY_FIELD_SIGNATURES.get(item_id)
        if not signatures or not all(_field_signature(item.get(field)) == signatures[field]
                                     for field in ("positive", "negative")):
            continue
        current = by_id[item_id]
        changed = False
        for field, signature in signatures.items():
            # 提示词未修改时，其余字段仍逐项判断，保留自定义名称、分组和参数。
            if _field_signature(item.get(field)) != signature:
                continue
            value = copy.deepcopy(current.get(field))
            if field == "category":
                value = available_category(value)
            if item.get(field) != value:
                item[field] = value
                changed = True
        if changed:
            item["updated_at"] = timestamp

    existing_ids = {item.get("id") for item in items}
    for number in range(11, 35):
        item_id = f"builtin_md_{number}"
        if item_id in existing_ids:
            continue
        item = copy.deepcopy(by_id[item_id])
        item["category"] = available_category(item.get("category"))
        item["created_at"] = timestamp
        item["updated_at"] = timestamp
        items.append(item)
    upgraded["catalog_version"] = PROMPT_CATALOG_VERSION
    return upgraded
