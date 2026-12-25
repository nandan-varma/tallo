-- `rare` is no longer a tier: every board is collected daily, and `hot` is the only priority label.
UPDATE `sources` SET `tier` = 'normal' WHERE `tier` = 'rare';
