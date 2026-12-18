"""Offline, single-image detector. No paths, URLs, OCR text or IDs on the wire."""
from pathlib import Path
import io
import os
import re
import subprocess
import sys

import cv2 as cv
import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parent
cv.setNumThreads(1)
cv.ocl.setUseOpenCL(False)
Image.MAX_IMAGE_PIXELS = 1024 * 1024


def red_mask(bgr):
    b, g, r = cv.split(bgr)
    return ((r > 115) & (cv.subtract(r, g) > 65) & (cv.subtract(r, b) > 45)).astype("uint8") * 255


def badge(bgr, gray):
    # The prohibition sign alone is not the symbol. Separately match the
    # ring, diagonal and the readable parts of BOTH digits inside the ring.
    red = red_mask(bgr)
    contours, _ = cv.findContours(red, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE)
    ref = cv.imread(str(ROOT / "badge-ref.png"), cv.IMREAD_COLOR)
    if ref is None:
        return False
    ref = cv.resize(ref, (88, 88), interpolation=cv.INTER_AREA)
    ref_red = red_mask(ref) > 0
    inner = cv.erode((~ref_red).astype("uint8"), np.ones((3, 3), "uint8")) > 0
    y, x = np.ogrid[:88, :88]
    radius = np.hypot(y - 43.5, x - 43.5)
    inner &= radius < 33
    digits = (cv.cvtColor(ref, cv.COLOR_BGR2GRAY) > 153) & inner
    spaces = inner & ~digits
    for c in sorted(contours, key=cv.contourArea, reverse=True)[:12]:
        left, top, w, h = cv.boundingRect(c)
        if min(w, h) < 28 or not 0.87 < w/h < 1.15:
            continue
        rect = np.s_[top:top+h, left:left+w]
        mask = cv.resize(red[rect], (88, 88)) > 125
        if np.mean(mask[ref_red]) < 0.76 or np.mean(mask[inner]) > 0.17:
            continue
        crop = cv.resize(gray[rect], (88, 88))
        diff = float(np.mean(crop[digits])) - np.mean(crop[spaces])
        if abs(diff) < 70:
            continue
        mid = (np.mean(crop[digits]) + np.mean(crop[spaces])) / 2
        fg = (crop > mid) if diff > 0 else (crop < mid)
        if np.mean(fg[spaces]) > 0.18:
            continue
        if all(np.mean(fg[digits & half]) >= 0.72 for half in [x < 41, x >= 41]):
            return True
    return False


def read_text(image, mode):
    ok, data = cv.imencode(".png", image)
    if not ok:
        return []
    result = subprocess.run(
        ["tesseract", "stdin", "stdout",
         "-l", "eng", "--psm", str(mode), "-c", "tessedit_create_tsv=1"],
        input=data.tobytes(), capture_output=True, check=True, timeout=1.7,
        env={"PATH": os.environ.get("PATH", os.defpath),
             "OMP_THREAD_LIMIT": "1", "LC_ALL": "C"})
    words = []
    for line in result.stdout.decode(errors="replace").splitlines()[1:]:
        fields = line.split("\t", 11)
        if len(fields) == 12 and fields[0] == "5" and fields[11].strip():
            words.append((fields[11].strip(), float(fields[10]), *map(int, fields[6:10])))
    return words


def text_boxes(image, mode):
    words = read_text(image, mode)
    for i, (word, confidence, x, y, w, h) in enumerate(words):
        if confidence < 65 or h < 14 or not 1.1 < w/h < 3.8:
            continue
        if not re.fullmatch(r"[\[(]?18\+[\])]?", word):
            continue
        # Exclude a split year or sum. Never whitelist digits in OCR: this
        # would convert a visually similar word into an apparent mark.
        nearby = [s for j,(s,_,a,b,c,d) in enumerate(words) if i != j
                  and max(b,y) < min(b+d,y+h) and max(x-a-c,a-x-w) < 0.8*h]
        if any(re.search(r"[\d+]", s) for s in nearby):
            continue
        yield x, y, w, h, confidence


def inspect(data):
    if not 0 < len(data) <= 1024*1024:
        return "unknown"
    with Image.open(io.BytesIO(data), formats=["JPEG", "PNG", "WEBP"]) as pic:
        if getattr(pic, "n_frames", 1) != 1 or min(pic.size) < 28 or max(pic.size) > 1024:
            return "unknown"
        bgr = cv.cvtColor(np.asarray(pic.convert("RGB")), cv.COLOR_RGB2BGR)
    gray = cv.cvtColor(bgr, cv.COLOR_BGR2GRAY)
    if badge(bgr, gray):
        return "marked"
    scale = min(2, 790 / max(gray.shape))
    gray = cv.resize(gray, None, fx=scale, fy=scale, interpolation=cv.INTER_CUBIC)
    for mode, source in [(11, gray), (6, cv.threshold(gray, 0, 255, cv.THRESH_BINARY+cv.THRESH_OTSU)[1])]:
        for x,y,w,h,conf in list(text_boxes(source, mode))[:3]:
            margin = max(5, h//4)
            roi = gray[max(0,y-margin):y+h+margin, max(0,x-margin):x+w+margin]
            roi = cv.resize(roi, None, fx=64/h, fy=64/h, interpolation=cv.INTER_CUBIC)
            if np.mean(roi[:4]) < 128:
                roi = cv.bitwise_not(roi)
            roi = cv.copyMakeBorder(roi, 14,14,14,14,cv.BORDER_CONSTANT,value=255)
            if any(max(conf, conf2) >= 84 for *_,conf2 in text_boxes(roi, 7)):
                return "marked"
    return "clear"


if __name__ == "__main__":
    try:
        print(inspect(sys.stdin.buffer.read(1024*1024+1)))
    except Exception:
        print("unknown")
