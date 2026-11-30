-- Income paid late in a month (a salary on the 30th) can count toward the next month's budget.
ALTER TABLE categories ADD COLUMN shift_day smallint CHECK (shift_day BETWEEN 2 AND 31);
