# Gann Square

A personal **Gann Square of Nine**. It has an adjustable range (for example 100 →
5000), cells that can show numbers or dates (days, trading days, weeks, months,
years), and the square-root price and time levels from any cell. It runs
offline. See [`docs/PLAN.md`](docs/PLAN.md) for the math and the roadmap.

## Install

```powershell
cd gann-square
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -e ".[dev]"
pytest
```

(On macOS/Linux, use `source .venv/bin/activate` instead of the Activate.ps1 line.)

## The interactive square

```powershell
gann render --open                                   # writes gann-square.html and opens it
gann render --start 100 --end 5000 -o s.html         # pre-filled range
gann render --dates 2026-01-02 --unit trading --open # open in date mode
```

On the page:

- **Look at** dates or prices, then pick the one to **start from**: type it at the top, step
  with ‹ ›, or click a cell. A date or price past the end makes the square bigger.
- **Show trend**: Up (red), Down (green), Both or Off. The marked cells are the ones
  ganninvestor.com marks. With dates, the lines run on to the edge of the square: dates after
  the chosen one are solid, the earlier part of each line is pale.
- **Next dates / Next prices** lists what comes next on each trend. The first date still to
  come is outlined; click a row to find it on the square. *Look further ahead* adds a year.
- **Angle levels** lists the square-root levels every 15°–180°. With dates it shows later
  dates only. They can be outlined on the square.
- **Settings**: range (start date, what each cell is worth, end date, or price from/to/step),
  lines, shading, arrows.
- Mark cells with a colour from the panel or by double-clicking. Arrow keys move the
  selected cell. The page is in English and Chinese.

Settings and marks are kept in that browser.

## Command line

```powershell
gann levels 1234.5                  # levels above/below every 45°
gann levels 1.0850 --scale 10000    # small prices: pick the scale or leave it on auto
gann where 1234 --start 100         # cell, ring, angle, nearest line
gann square --end 49 --mark 30      # print the square, cross blue, diagonals red
gann square --end 81 --mark 50 --trend both  # up / down / both trends from pivot 50
gann square --end 25 --dates 2026-01-01 --unit month
gann time 2026-01-02 --unit trading # dates on the crosses/diagonals from a pivot
```

## Publishing it as a website

`docs/gann-square/index.html` (at the repo root) is a ready-to-serve copy of the page. It is
not live on GitHub Pages: the workflow on `main` publishes the game there, and a repo has
one Pages site. To serve both, add this folder to what that workflow uploads.

After changing the page, refresh that copy (a test fails if you forget):

```powershell
gann render -o ../docs/gann-square/index.html
```
