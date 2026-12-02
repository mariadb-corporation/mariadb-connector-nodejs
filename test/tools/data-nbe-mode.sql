-- the statements changing sql_mode change the meaning of a backslash in the following ones
SET @OLD_SQL_MODE=@@SQL_MODE;
SET SESSION sql_mode='NO_BACKSLASH_ESCAPES';
INSERT INTO nbe_import VALUES (1, 'C:\');
INSERT INTO nbe_import VALUES (2, 'a;b');
SET SESSION sql_mode='';
INSERT INTO nbe_import VALUES (3, 'it\'s;');
INSERT INTO nbe_import VALUES (4, 'C:\\');
/*!40101 SET SQL_MODE=@OLD_SQL_MODE */;
INSERT INTO nbe_import VALUES (5, 'end');
